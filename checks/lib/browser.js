/**
 * Browser factory.
 *
 * Maps the `device` label to a Playwright engine and viewport.
 *
 * IMPORTANT: `webkit-emu` runs the WebKit engine, not iOS. It is used for
 * objective measurements only. iOS-specific behaviour (safe-area, keyboard
 * zoom, bounce) must be verified manually per method/ios-manual-checklist.md.
 */

import { chromium, webkit } from 'playwright';
import { VIEWPORT_PRESETS } from './cli.js';

const ENGINE_MAP = {
  'webkit-emu': { engine: 'webkit', preset: 'webkit-emu' },
  'chromium-emu': { engine: 'chromium', preset: 'chromium-emu' },
};

/**
 * @param {string} device one of DEVICES from cli.js
 * @returns {Promise<{browser: import('playwright').Browser, context: import('playwright').BrowserContext, label: string}>}
 */
export async function createBrowser(device) {
  const mapping = ENGINE_MAP[device];

  if (!mapping) {
    // Real devices are driven by a human outside this script.
    // They still get a context so that screenshots can be attached manually.
    throw new Error(
      `Device "${device}" has no automation mapping. ` +
        'Real-device runs are recorded manually; do not use this script for them.'
    );
  }

  const browserType = mapping.engine === 'webkit' ? webkit : chromium;
  const browser = await browserType.launch();

  const preset = VIEWPORT_PRESETS[mapping.preset];
  const context = await browser.newContext({
    viewport: { width: preset.width, height: preset.height },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: buildUserAgent(mapping.engine),
  });

  return { browser, context, label: preset.label };
}

function buildUserAgent(engine) {
  if (engine === 'webkit') {
    return (
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) ' +
      'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
    );
  }
  return (
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
  );
}

/**
 * Navigate and wait for the page to settle.
 * `networkidle` is intentionally avoided: it never settles on pages with
 * long-polling or analytics beacons and produces false timeouts.
 *
 * @param {import('playwright').Page} page
 * @param {string} url
 */
export async function gotoSettled(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // Let late layout shifts and lazy content settle.
  await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
}