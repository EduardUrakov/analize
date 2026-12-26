#!/usr/bin/env node
/**
 * Performance check.
 *
 * Collects Core Web Vitals available through the Performance API in both
 * Chromium and WebKit, plus navigation and resource timing.
 *
 * LCP and CLS are observed from page init so that early paints are captured.
 * Note: LCP is only final once the page stops producing large paints, so the
 * value read here is the best available without a full Lighthouse run.
 * For an official Lighthouse report run the CLI separately and attach it to raw/.
 *
 * Usage:
 *   node checks/perf.js --targets checks/targets.json --out runs/<run> --device chromium-emu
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
import { createBrowser } from './lib/browser.js';
import { makeFinding, assignIds, writeFindings } from './lib/findings.js';

// Thresholds from web.dev, mobile "poor" boundary.
const THRESHOLDS = {
  lcp_ms: 2500,
  cls: 0.1,
  ttfb_ms: 800,
};

const args = parseArgs(process.argv.slice(2), {
  ...COMMON_ARGS,
  stage: { type: 'string', default: 'landing' },
});

const device = assertDevice(args.device);

const targetsRaw = JSON.parse(readFileSync(args.targets, 'utf8'));
const pages = targetsRaw.pages ?? [];

const outDir = resolveOut(args.out, 'raw');
await ensureDir(outDir);

const env = `${args.width}x${args.height} · DPR 3 · ${device}`;
const findings = [];
const measurements = [];

const { browser, context } = await createBrowser(device);

// Registered before any page script runs, so early paints are observed.
await context.addInitScript(() => {
  window.__auditPerf = { lcp_ms: 0, cls: 0, lcp_element: '' };

  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (!last) return;
      window.__auditPerf.lcp_ms = Math.round(last.startTime);
      window.__auditPerf.lcp_element = last.element
        ? last.element.tagName.toLowerCase()
        : '';
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {
    // Observer unsupported: value stays 0 and is reported as unavailable.
  }

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          window.__auditPerf.cls += entry.value;
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {
    // Observer unsupported: value stays 0 and is reported as unavailable.
  }
});

for (const target of pages) {
  const page = await context.newPage();

  try {
    await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {});
    // Give late layout shifts and lazy images a moment to report.
    await page.waitForTimeout(3000);

    const result = await page.evaluate(() => {
      const perf = window.__auditPerf ?? { lcp_ms: 0, cls: 0, lcp_element: '' };

      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource');

      const totalTransfer = resources.reduce(
        (sum, r) => sum + (r.transferSize || 0),
        0
      );

      const byType = {};
      for (const r of resources) {
        const kind = r.initiatorType || 'other';
        byType[kind] = (byType[kind] ?? 0) + 1;
      }

      const slowest = [...resources]
        .sort((a, b) => (b.duration || 0) - (a.duration || 0))
        .slice(0, 5)
        .map((r) => ({
          name: r.name.split('/').pop().slice(0, 60),
          type: r.initiatorType,
          duration_ms: Math.round(r.duration || 0),
          transfer_kb: Math.round((r.transferSize || 0) / 1024),
        }));

      return {
        lcp_ms: perf.lcp_ms,
        cls: Number(perf.cls.toFixed(4)),
        lcp_element: perf.lcp_element,
        ttfb_ms: nav ? Math.round(nav.responseStart) : null,
        dom_content_loaded_ms: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        load_ms: nav ? Math.round(nav.loadEventEnd) : null,
        resource_count: resources.length,
        transfer_kb: Math.round(totalTransfer / 1024),
        resource_types: byType,
        slowest_resources: slowest,
      };
    });

    measurements.push({
      url: target.url,
      id: target.id ?? null,
      stage: args.stage,
      device,
      ...result,
      // An LCP of exactly 0 means the observer never fired: the page loaded,
      // but its largest paint is unknown. 0 passes any threshold, so without
      // this flag such a page silently disappears from the report while still
      // being counted in "pages measured".
      lcp_measured: (result.lcp_ms ?? 0) > 0,
    });
  } catch (error) {
    measurements.push({
      url: target.url,
      id: target.id ?? null,
      stage: args.stage,
      device,
      error: String(error.message),
    });
  } finally {
    await page.close();
  }
}

await browser.close();

// Turn measurements into findings.
for (const m of measurements) {
  const base = {
    scenario: 'checks',
    step: `perf:${m.url}`,
    device: m.device,
    env,
    class: 'measured',
    stage: m.stage,
    repro: [
      `Открыть ${m.url}`,
      'Снять метрики Performance API на мобильном вьюпорте',
      'Смотреть perf.json',
    ],
  };

  if (m.error) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `Замер не выполнен: ${m.error}`,
        expected: 'Страница измеряется',
        severity: 'minor',
        conversion_impact: 1,
        effort: 'S',
        metric: { error: m.error },
        recommendation: 'Проверить доступность страницы и повторить замер',
      })
    );
    continue;
  }

  if (m.lcp_ms > THRESHOLDS.lcp_ms) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `LCP ${m.lcp_ms}ms при пороге ${THRESHOLDS.lcp_ms}ms`,
        expected: `LCP не медленнее ${THRESHOLDS.lcp_ms}ms на мобильном`,
        severity: m.lcp_ms > THRESHOLDS.lcp_ms * 2 ? 'major' : 'minor',
        conversion_impact: m.lcp_ms > THRESHOLDS.lcp_ms * 2 ? 4 : 2,
        effort: 'M',
        metric: {
          lcp_ms: m.lcp_ms,
          threshold_ms: THRESHOLDS.lcp_ms,
          lcp_element: m.lcp_element,
          slowest_resources: m.slowest_resources,
        },
        recommendation:
          'Оптимизировать главный элемент первого экрана: сжать изображение, убрать блокирующие скрипты, добавить preload',
      })
    );
  }

  if (m.cls > THRESHOLDS.cls) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `CLS ${m.cls} при пороге ${THRESHOLDS.cls}`,
        expected: `CLS не выше ${THRESHOLDS.cls}`,
        severity: 'major',
        conversion_impact: 3,
        effort: 'M',
        metric: { cls: m.cls, threshold: THRESHOLDS.cls },
        recommendation:
          'Задать размеры изображениям и блокам заранее, чтобы контент не прыгал при загрузке',
      })
    );
  }

  if (m.ttfb_ms !== null && m.ttfb_ms > THRESHOLDS.ttfb_ms) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `TTFB ${m.ttfb_ms}ms при пороге ${THRESHOLDS.ttfb_ms}ms`,
        expected: `TTFB не медленнее ${THRESHOLDS.ttfb_ms}ms`,
        severity: 'minor',
        conversion_impact: 2,
        effort: 'L',
        metric: { ttfb_ms: m.ttfb_ms, threshold_ms: THRESHOLDS.ttfb_ms },
        recommendation:
          'Ускорить ответ сервера: кэширование, CDN или оптимизация backend-обработчика',
      })
    );
  }

  if (m.transfer_kb > 2000) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `Суммарный вес страницы ${m.transfer_kb}KB при ${m.resource_count} ресурсах`,
        expected: 'Вес первого экрана укладывается в 2MB на мобильном трафике',
        severity: 'minor',
        conversion_impact: 2,
        effort: 'M',
        metric: {
          transfer_kb: m.transfer_kb,
          resource_count: m.resource_count,
          resource_types: m.resource_types,
        },
        recommendation: 'Убрать неиспользуемые скрипты и сжать медиа',
      })
    );
  }
}

assignIds(findings);

const findingsPath = join(outDir, `perf-${device}.json`);
const { problems, summary } = await writeFindings(
  findingsPath,
  findings,
  resolveOut(args.out, '')
);

writeFileSync(
  join(outDir, `perf-${device}.measurements.json`),
  JSON.stringify({ device, measurements }, null, 2),
  'utf8'
);

const lcpUnmeasured = measurements.filter((m) => !m.lcp_measured);

writeFileSync(
  join(outDir, `perf-${device}.summary.txt`),
  [
    `device: ${device}`,
    `pages measured: ${measurements.length}`,
    `lcp measured: ${measurements.length - lcpUnmeasured.length}/${measurements.length}`,
    `findings: ${findings.length}`,
    `blocker: ${summary.by_severity.blocker}`,
    `major: ${summary.by_severity.major}`,
    `minor: ${summary.by_severity.minor}`,
    '',
    'Per page:',
    ...measurements.map(
      (m) =>
        ` ${m.url} → LCP ${m.lcp_measured ? `${m.lcp_ms}ms` : 'n/a (not observed)'} · CLS ${m.cls ?? 'n/a'} · TTFB ${m.ttfb_ms ?? 'n/a'}ms · ${m.transfer_kb ?? 0}KB`
    ),
    '',
    lcpUnmeasured.length
      ? `LCP NOT OBSERVED on ${lcpUnmeasured.length} page(s) - excluded from the report, not passing:`
      : '',
    ...lcpUnmeasured.map((m) => ` - ${m.url}`),
    problems.length ? '' : '',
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