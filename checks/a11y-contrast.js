#!/usr/bin/env node
/**
 * Readability and accessibility check.
 *
 * Deterministic subset only:
 *   - text/background contrast ratio against WCAG AA thresholds
 *   - images without alt text
 *   - form controls without an accessible name
 *   - heading structure gaps
 *
 * This is NOT a full accessibility audit. Screen reader behaviour, keyboard
 * traps and ARIA semantics require manual review.
 *
 * Usage:
 *   node checks/a11y-contrast.js --targets checks/targets.json --out runs/<run> --device webkit-emu
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseArgs,
  COMMON_ARGS,
  assertDevice,
  resolveOut,
  ensureDir,
} from './lib/cli.js';
import { createBrowser, gotoSettled } from './lib/browser.js';
import { makeFinding, assignIds, writeFindings } from './lib/findings.js';

const AA_NORMAL = 4.5;
const AA_LARGE = 3.0;
const LARGE_TEXT_PX = 24;
const LARGE_TEXT_BOLD_PX = 18.66;

const args = parseArgs(process.argv.slice(2), {
  ...COMMON_ARGS,
  stage: { type: 'string', default: 'landing' },
});

const device = assertDevice(args.device);

const targetsRaw = JSON.parse(readFileSync(args.targets, 'utf8'));
const pages = targetsRaw.pages ?? [];

const outDir = resolveOut(args.out, 'raw');
const shotDir = resolveOut(args.out, 'screenshots');
await ensureDir(outDir);
await ensureDir(shotDir);

const env = `${args.width}x${args.height} · DPR 3 · ${device}`;
const findings = [];

const { browser, context } = await createBrowser(device);

for (const target of pages) {
  const base = {
    scenario: 'checks',
    step: `a11y:${target.url}`,
    device,
    env,
    class: 'measured',
    stage: args.stage,
    repro: [
      `Открыть ${target.url}`,
      `Выставить вьюпорт ${args.width}x${args.height}`,
      'Смотреть вывод a11y-contrast.json',
    ],
  };

  const page = await context.newPage();

  try {
    await gotoSettled(page, target.url);

    const result = await page.evaluate(
      ({ aaNormal, aaLarge, largePx, largeBoldPx }) => {
        // --- colour helpers -------------------------------------------------
        const parseColor = (value) => {
          if (!value) return null;
          const match = value.match(/rgba?\(([^)]+)\)/);
          if (!match) return null;
          const parts = match[1].split(',').map((p) => parseFloat(p.trim()));
          return {
            r: parts[0],
            g: parts[1],
            b: parts[2],
            a: parts.length > 3 ? parts[3] : 1,
          };
        };

        const relativeLuminance = ({ r, g, b }) => {
          const channel = (c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return (
            0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
          );
        };

        const contrastRatio = (fg, bg) => {
          const l1 = relativeLuminance(fg);
          const l2 = relativeLuminance(bg);
          const lighter = Math.max(l1, l2);
          const darker = Math.min(l1, l2);
          return (lighter + 0.05) / (darker + 0.05);
        };

        const alphaBlend = (fg, bg) => {
          const a = fg.a;
          return {
            r: fg.r * a + bg.r * (1 - a),
            g: fg.g * a + bg.g * (1 - a),
            b: fg.b * a + bg.b * (1 - a),
            a: 1,
          };
        };

        // Walk up the tree until an opaque background is found.
        const resolveBackground = (el) => {
          let node = el;
          while (node && node !== document.documentElement) {
            const style = getComputedStyle(node);
            const color = parseColor(style.backgroundColor);
            const hasImage =
              style.backgroundImage && style.backgroundImage !== 'none';

            if (color && color.a > 0.95) {
              return { color, hasImage, source: node.tagName.toLowerCase() };
            }
            if (hasImage) {
              return { color: null, hasImage: true, source: node.tagName.toLowerCase() };
            }
            node = node.parentElement;
          }

          // parseColor returns an object even for "rgba(0, 0, 0, 0)", so a
          // plain ?? chain would treat a transparent root as opaque black and
          // report a bogus 1:1 ratio. Transparent means "fall through to the
          // browser default", which is white unless the page says otherwise.
          const DEFAULT_BG = { r: 255, g: 255, b: 255, a: 1 };

          const opaqueRoot = (value) => {
            const parsed = parseColor(value);
            return parsed && parsed.a > 0.05 ? parsed : null;
          };

          const rootColor =
            opaqueRoot(getComputedStyle(document.documentElement).backgroundColor) ??
            opaqueRoot(getComputedStyle(document.body).backgroundColor) ??
            DEFAULT_BG;

          return { color: rootColor, hasImage: false, source: 'root' };
        };

        const isVisible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none') return false;
          if (style.visibility === 'hidden') return false;
          if (Number(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          // A collapsed box (1x1 px) is a visually-hidden or broken element,
          // not text the user reads. Its colour against the parent background
          // says nothing about legibility, and it produced a bogus 1:1 ratio.
          return rect.width > 2 && rect.height > 2;
        };

        // --- contrast -------------------------------------------------------
        const lowContrast = [];
        const unknownBackground = [];

        for (const el of document.querySelectorAll('body *')) {
          if (!isVisible(el)) continue;
          if (el.children.length > 0) continue;

          const text = (el.textContent || '').trim();
          if (text.length < 3) continue;

          const style = getComputedStyle(el);
          const fg = parseColor(style.color);
          if (!fg) continue;

          const fontSize = parseFloat(style.fontSize);
          const fontWeight = parseInt(style.fontWeight, 10) || 400;
          const isLarge =
            fontSize >= largePx || (fontSize >= largeBoldPx && fontWeight >= 700);
          const required = isLarge ? aaLarge : aaNormal;

          const bgInfo = resolveBackground(el);

          if (!bgInfo.color) {
            if (lowContrast.length + unknownBackground.length < 10) {
              unknownBackground.push({
                text: text.slice(0, 40),
                reason: 'background-image',
                source: bgInfo.source,
              });
            }
            continue;
          }

          const fgResolved = fg.a < 1 ? alphaBlend(fg, bgInfo.color) : fg;
          const ratio = contrastRatio(fgResolved, bgInfo.color);

          if (ratio < required && lowContrast.length < 25) {
            lowContrast.push({
              tag: el.tagName.toLowerCase(),
              text: text.slice(0, 40),
              font_size_px: fontSize,
              ratio: Number(ratio.toFixed(2)),
              required,
              background_source: bgInfo.source,
            });
          }
        }

        // --- images without alt --------------------------------------------
        const imagesWithoutAlt = [];
        for (const img of document.querySelectorAll('img')) {
          // A dead <img> (no src, no srcset, zero natural size) never renders:
          // it is a leftover node inside a closed modal, not an image a visitor
          // sees. Missing alt on it is not an accessibility defect.
          const hasSource = img.getAttribute('src') || img.getAttribute('srcset');
          if (!hasSource && img.naturalWidth === 0) continue;

          if (!img.hasAttribute('alt')) {
            imagesWithoutAlt.push({
              src: (img.getAttribute('src') || '').split('/').pop().slice(0, 40),
              width_px: Math.round(img.getBoundingClientRect().width),
            });
          }
          if (imagesWithoutAlt.length >= 15) break;
        }

        // --- form controls without accessible name -------------------------
        const unnamedControls = [];
        for (const control of document.querySelectorAll(
          'input, select, textarea'
        )) {
          if (control.type === 'hidden') continue;

          const hasLabel =
            control.labels && control.labels.length > 0;
          const hasAria =
            control.getAttribute('aria-label') ||
            control.getAttribute('aria-labelledby');
          const hasTitle = control.getAttribute('title');
          const hasPlaceholderOnly =
            !hasLabel && !hasAria && !hasTitle && control.getAttribute('placeholder');

          if (!hasLabel && !hasAria && !hasTitle) {
            unnamedControls.push({
              tag: control.tagName.toLowerCase(),
              type: control.type || '',
              placeholder_only: Boolean(hasPlaceholderOnly),
            });
          }
          if (unnamedControls.length >= 15) break;
        }

        // --- heading structure ---------------------------------------------
        const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')]
          .map((h) => ({
            level: Number(h.tagName[1]),
            text: (h.textContent || '').trim().slice(0, 40),
          }));

        const headingGaps = [];
        let previous = 0;
        for (const h of headings) {
          if (previous > 0 && h.level > previous + 1) {
            headingGaps.push({
              from: previous,
              to: h.level,
              text: h.text,
            });
          }
          previous = h.level;
        }

        const h1Count = headings.filter((h) => h.level === 1).length;

        return {
          low_contrast: lowContrast,
          unknown_background: unknownBackground,
          images_without_alt: imagesWithoutAlt,
          unnamed_controls: unnamedControls,
          heading_gaps: headingGaps,
          h1_count: h1Count,
          headings_total: headings.length,
        };
      },
      {
        aaNormal: AA_NORMAL,
        aaLarge: AA_LARGE,
        largePx: LARGE_TEXT_PX,
        largeBoldPx: LARGE_TEXT_BOLD_PX,
      }
    );

    const shotName = `a11y-${target.id || target.url.replace(/\W+/g, '-')}-${device}.png`;
    await page.screenshot({ path: join(shotDir, shotName) });

    // Forward slash is used deliberately: findings.json travels between
    // machines, and path.join would emit backslashes on Windows.
    const withShot = { ...base, screenshot: `screenshots/${shotName}` };

    if (result.low_contrast.length > 0) {
      const worst = Math.min(...result.low_contrast.map((c) => c.ratio));
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.low_contrast.length} текстовых элемента с контрастом ниже WCAG AA (минимум ${worst}:1)`,
          expected: `Контраст не ниже ${AA_NORMAL}:1 для обычного текста и ${AA_LARGE}:1 для крупного`,
          severity: worst < 2 ? 'major' : 'minor',
          conversion_impact: worst < 2 ? 3 : 2,
          effort: 'S',
          metric: {
            low_contrast_count: result.low_contrast.length,
            worst_ratio: worst,
            items: result.low_contrast,
          },
          recommendation: 'Поднять контраст текста: осветлить фон подтекста или затемнить сам текст',
        })
      );
    }

    if (result.unnamed_controls.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.unnamed_controls.length} поля формы без доступного имени`,
          expected: 'У каждого поля есть label или aria-label',
          severity: 'major',
          conversion_impact: 3,
          effort: 'S',
          metric: {
            unnamed_count: result.unnamed_controls.length,
            items: result.unnamed_controls,
          },
          recommendation: 'Добавить label к каждому полю формы; placeholder не заменяет label',
        })
      );
    }

    if (result.images_without_alt.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.images_without_alt.length} изображений без атрибута alt`,
          expected: 'У содержательных изображений заполнен alt',
          severity: 'minor',
          conversion_impact: 1,
          effort: 'S',
          metric: {
            images_without_alt: result.images_without_alt.length,
            items: result.images_without_alt,
          },
          recommendation: 'Заполнить alt для содержательных изображений, для декоративных поставить alt=""',
        })
      );
    }

    // A page with no headings at all is not a heading-structure defect.
    // Only report when headings exist and their structure is wrong.
    if (result.headings_total > 0 && (result.heading_gaps.length > 0 || result.h1_count !== 1)) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `Нарушена иерархия заголовков: h1 — ${result.h1_count} шт., пропусков уровней — ${result.heading_gaps.length}`,
          expected: 'Ровно один h1 и отсутствие пропусков уровней',
          severity: 'minor',
          conversion_impact: 1,
          effort: 'S',
          metric: {
            h1_count: result.h1_count,
            headings_total: result.headings_total,
            heading_gaps: result.heading_gaps,
          },
          recommendation: 'Выстроить иерархию заголовков без пропуска уровней',
        })
      );
    }
  } catch (error) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `Проверка не завершилась: ${error.message}`,
        expected: 'Страница открывается и проходит замер',
        severity: 'minor',
        conversion_impact: 1,
        effort: 'S',
        metric: { error: String(error.message) },
        recommendation: 'Проверить доступность страницы и повторить замер',
      })
    );
  } finally {
    await page.close();
  }
}

await browser.close();

assignIds(findings);

const findingsPath = join(outDir, `a11y-contrast-${device}.json`);
const { problems, summary } = await writeFindings(
  findingsPath,
  findings,
  resolveOut(args.out, '')
);

writeFileSync(
  join(outDir, `a11y-contrast-${device}.summary.txt`),
  [
    `device: ${device}`,
    `pages checked: ${pages.length}`,
    `findings: ${findings.length}`,
    `blocker: ${summary.by_severity.blocker}`,
    `major: ${summary.by_severity.major}`,
    `minor: ${summary.by_severity.minor}`,
    problems.length ? 'SCHEMA PROBLEMS:' : '',
    ...problems.map((p) => ` - ${p}`),
    '',
  ].join('\n'),
  'utf8'
);

console.log(JSON.stringify(summary, null, 2));

if (problems.length) {
  console.error(`\nSchema problems (${problems.length}):`);
  problems.forEach((p) => console.error(` - ${p}`));
  process.exitCode = 1;
}