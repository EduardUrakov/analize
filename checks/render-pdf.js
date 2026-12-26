#!/usr/bin/env node
/**
 * Render a run's report.html into report.pdf.
 *
 * The report is the client-facing artefact; PDF is the format that actually
 * gets sent. This script only converts the already-rendered HTML, so the
 * findings registry stays the single source of truth.
 *
 * page.pdf() is a Chromium-only API, so this always launches Chromium even
 * though the measurements may have come from WebKit. The PDF is a document,
 * not a device capture, so the desktop viewport is used rather than a mobile
 * preset.
 *
 * Two things must happen before printing:
 *   1. Every <details> is opened. The report hides metrics and screenshots
 *      behind collapsed <details>; a collapsed element prints as its summary
 *      line only, silently dropping the evidence.
 *   2. Every <img> is forced to load. Screenshots use loading="lazy"; a lazy
 *      image that has not entered the viewport never fires and prints blank.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { parseArgs } from './lib/cli.js';

const args = parseArgs(process.argv.slice(2), {
  run: { type: 'string', required: true },
});

const runDir = resolve(args.run);
const htmlPath = join(runDir, 'report.html');
const pdfPath = join(runDir, 'report.pdf');

if (!existsSync(htmlPath)) {
  console.error(`No report.html in ${runDir}. Run render-report.js first.`);
  process.exit(1);
}

// Sanity check the HTML is not an empty stub.
const html = readFileSync(htmlPath, 'utf8');
if (html.length < 500) {
  console.error(`report.html looks empty (${html.length} bytes). Re-run render-report.js.`);
  process.exit(1);
}

// --allow-file-access-from-files is required so the report can re-encode its
// screenshots through a canvas. Without it Chromium treats file:// images as
// cross-origin, the canvas becomes tainted, and toDataURL() throws — the
// compression below would silently no-op and the PDF would stay huge.
const browser = await chromium.launch({
  args: ['--allow-file-access-from-files'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load', timeout: 60000 });

// Open every collapsed section and force lazy images to load.
await page.evaluate(async () => {
  for (const d of document.querySelectorAll('details')) d.open = true;
  const images = [...document.querySelectorAll('img')];
  await Promise.all(
    images.map(
      (img) =>
        new Promise((done) => {
          img.loading = 'eager';
          if (img.complete) return done();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          // Kick the load for images that are still lazy.
          const src = img.getAttribute('src');
          if (src && !img.src) img.src = src;
        })
    )
  );
});

// Downscale screenshots before printing. The run stores them at
// deviceScaleFactor 3 (about 1170x2532 px each); embedding all of them at full
// size produces a 60+ MB PDF that is unusable as an email attachment. Capping
// the longest side and re-encoding as JPEG keeps the evidence readable while
// cutting the file by an order of magnitude. The original files on disk are
// untouched; only the printed copy is compressed.
const compressReport = { maxWidth: 900, quality: 0.72 };
await page.evaluate(async ({ maxWidth, quality }) => {
  const images = [...document.querySelectorAll('img')];
  for (const img of images) {
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (!naturalW || !naturalH) continue;
    const scale = Math.min(1, maxWidth / Math.max(naturalW, naturalH));
    if (scale >= 1) continue; // already small enough
    try {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(naturalW * scale);
      canvas.height = Math.round(naturalH * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      img.src = canvas.toDataURL('image/jpeg', quality);
    } catch {
      // A tainted canvas (cross-origin image) cannot be re-encoded; keep the
      // original source rather than drop the evidence.
    }
  }
}, compressReport);

// Give the layout a beat to reflow after opening details and re-encoding.
await page.waitForTimeout(800);

await page.pdf({
  path: pdfPath,
  format: 'A4',
  printBackground: true,
  margin: { top: '16mm', bottom: '16mm', left: '12mm', right: '12mm' },
  displayHeaderFooter: true,
  headerTemplate: '<span></span>',
  footerTemplate:
    '<div style="font-size:9px;color:#5d6470;width:100%;text-align:center;' +
    'font-family:-apple-system,Segoe UI,Roboto,sans-serif;">' +
    'UX-аудит · <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
});

await browser.close();

console.log(`Source: ${htmlPath}`);
console.log(`Written: ${pdfPath}`);