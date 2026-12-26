#!/usr/bin/env node
/**
 * Touch target check.
 *
 * Measures interactive elements against the 44x44 CSS pixel guideline and
 * reports pairs of controls placed closer than the minimum gap.
 *
 * Usage:
 *   node checks/touch-targets.js --targets checks/targets.json --out runs/<run> --device webkit-emu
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

const MIN_TARGET_PX = 44;
const MIN_GAP_PX = 8;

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
    step: `touch:${target.url}`,
    device,
    env,
    class: 'measured',
    stage: args.stage,
    repro: [
      `Открыть ${target.url}`,
      `Выставить вьюпорт ${args.width}x${args.height}`,
      'Смотреть вывод touch-targets.json',
    ],
  };

  const page = await context.newPage();

  try {
    await gotoSettled(page, target.url);

    const result = await page.evaluate(
      ({ minTarget, minGap }) => {
        const SELECTOR =
          'a, button, input, select, textarea, [role="button"], [role="link"], ' +
          '[role="menuitem"], [role="tab"], [onclick], [tabindex]:not([tabindex="-1"])';

        const isVisible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none') return false;
          if (style.visibility === 'hidden') return false;
          if (Number(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const describe = (el) => {
          const rect = el.getBoundingClientRect();
          const label =
            (el.getAttribute('aria-label') ||
              el.textContent ||
              el.getAttribute('value') ||
              el.getAttribute('placeholder') ||
              '')
              .trim()
              .replace(/\s+/g, ' ')
              .slice(0, 50);

          return {
            tag: el.tagName.toLowerCase(),
            label,
            width_px: Math.round(rect.width),
            height_px: Math.round(rect.height),
            top_px: Math.round(rect.top),
            left_px: Math.round(rect.left),
          };
        };

        // True if the element lives inside a fixed/sticky container (e.g. a
        // sticky header). Such elements float above the scrolling content, so
        // their viewport proximity to a normal-flow element is an artifact of
        // the scroll position, not layout adjacency.
        const hasFixedAncestor = (el) => {
          let node = el.parentElement;
          while (node) {
            const pos = getComputedStyle(node).position;
            if (pos === 'fixed' || pos === 'sticky') return true;
            node = node.parentElement;
          }
          return false;
        };

        const controls = [];
        // Elements skipped because they are not discrete tappable targets:
        // inline text links and hidden fixed overlays. Counted for
        // transparency in the metric.
        let excludedNonTarget = 0;
        for (const el of document.querySelectorAll(SELECTOR)) {
          if (!isVisible(el)) continue;
          // Skip elements whose real target is a larger wrapper.
          if (el.dataset.auditSkip === 'true') continue;
          // WCAG 2.5.8 exempts targets that are inline in a sentence or block
          // of text. Links inside flex/grid containers are blockified by the
          // layout, so their computed display is block/flex, not "inline" —
          // only links sitting in normal text flow (paragraphs, footer
          // contact lines) compute to "inline". Those are text references,
          // not discrete action targets, and measuring them against a 44px
          // target or an 8px gap produces false positives: an inline link's
          // box can overlap its neighbour by a pixel, yielding gap_px = -1.
          const style = getComputedStyle(el);
          if (style.display === 'inline') {
            excludedNonTarget += 1;
            continue;
          }
          // Fixed elements that sit entirely outside the viewport are hidden
          // overlays, not tappable controls: skip-to-content links parked
          // above the page (top: -76px until focused) and off-canvas menus
          // slid off-screen. They are never visible to tap, so measuring their
          // size or gap is meaningless. A visible fixed element (sticky
          // header, fixed CTA) intersects the viewport and is kept.
          const rect = el.getBoundingClientRect();
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const outsideViewport =
            rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw;
          if (style.position === 'fixed' && outsideViewport) {
            excludedNonTarget += 1;
            continue;
          }
          controls.push({ el, fixedContext: hasFixedAncestor(el), ...describe(el) });
        }

        const tooSmall = controls
          .filter(
            (c) =>
              c.width_px < minTarget ||
              c.height_px < minTarget
          )
          .map((c) => ({
            ...c,
            smallest_side_px: Math.min(c.width_px, c.height_px),
          }));

        // Gap check between controls that actually sit next to each other.
        const closePairs = [];
        for (let i = 0; i < controls.length; i += 1) {
          for (let j = i + 1; j < controls.length; j += 1) {
            const a = controls[i];
            const b = controls[j];

            // A fixed/sticky element and a normal-flow element only meet in
            // viewport coordinates because of the scroll position: the sticky
            // header logo "touches" whatever content happens to pass under it.
            // They are not adjacent in the layout, so the pair is not reported.
            // Two elements in the same positioning context are compared.
            if (a.fixedContext !== b.fixedContext) continue;

            // The 8px gap norm prevents mistaps between adjacent controls.
            // When both controls are already at or above the minimum touch
            // target (44px), each is individually easy to activate, and tight
            // stacking is not a mistap risk. Large stacked lists — footer
            // contact rows, service price rows — sit a pixel apart purely from
            // grid row rounding (pitch 51px, box 52px → gap_px = -1), which is
            // a layout artifact, not a usability defect. Only pairs where at
            // least one control is below the minimum target size are reported.
            const aSmall = Math.min(a.width_px, a.height_px) < minTarget;
            const bSmall = Math.min(b.width_px, b.height_px) < minTarget;
            if (!aSmall && !bSmall) continue;

            // Vertical separation.
            const verticalGap = Math.max(
              a.top_px - (b.top_px + b.height_px),
              b.top_px - (a.top_px + a.height_px)
            );
            // Horizontal separation.
            const horizontalGap = Math.max(
              a.left_px - (b.left_px + b.width_px),
              b.left_px - (a.left_px + a.width_px)
            );

            const gap = Math.max(verticalGap, horizontalGap);
            if (gap < minGap && gap >= -2) {
              closePairs.push({
                a: { label: a.label, tag: a.tag },
                b: { label: b.label, tag: b.tag },
                gap_px: gap,
              });
            }
          }
        }

        return {
          controls_total: controls.length,
          excluded_non_target: excludedNonTarget,
          too_small: tooSmall.slice(0, 25),
          too_small_count: tooSmall.length,
          close_pairs: closePairs.slice(0, 15),
          close_pairs_count: closePairs.length,
        };
      },
      { minTarget: MIN_TARGET_PX, minGap: MIN_GAP_PX }
    );

    const shotName = `touch-${target.id || target.url.replace(/\W+/g, '-')}-${device}.png`;
    await page.screenshot({ path: join(shotDir, shotName) });

    // Forward slash is used deliberately: findings.json travels between
    // machines, and path.join would emit backslashes on Windows.
    const withShot = { ...base, screenshot: `screenshots/${shotName}` };

    if (result.too_small_count > 0) {
      const worst = Math.min(
        ...result.too_small.map((c) => c.smallest_side_px)
      );
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.too_small_count} интерактивных элемента меньше ${MIN_TARGET_PX}x${MIN_TARGET_PX}px (минимум ${worst}px)`,
          expected: `Интерактивные элементы не меньше ${MIN_TARGET_PX}x${MIN_TARGET_PX}px`,
          severity: worst < 24 ? 'major' : 'minor',
          conversion_impact: worst < 24 ? 3 : 2,
          effort: 'S',
          metric: {
            too_small_count: result.too_small_count,
            controls_total: result.controls_total,
            excluded_non_target: result.excluded_non_target,
            worst_side_px: worst,
            items: result.too_small,
          },
          recommendation: `Увеличить тач-зону до ${MIN_TARGET_PX}x${MIN_TARGET_PX}px через padding или min-height`,
        })
      );
    }

    if (result.close_pairs_count > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.close_pairs_count} пары элементов расположены ближе ${MIN_GAP_PX}px друг к другу`,
          expected: `Между соседними действиями зазор не меньше ${MIN_GAP_PX}px`,
          severity: 'minor',
          conversion_impact: 2,
          effort: 'S',
          metric: {
            close_pairs_count: result.close_pairs_count,
            items: result.close_pairs,
          },
          recommendation: 'Увеличить отступ между соседними кнопками и ссылками',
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

const findingsPath = join(outDir, `touch-targets-${device}.json`);
const { problems, summary } = await writeFindings(
  findingsPath,
  findings,
  resolveOut(args.out, '')
);

writeFileSync(
  join(outDir, `touch-targets-${device}.summary.txt`),
  [
    `device: ${device}`,
    `viewport: ${args.width}x${args.height} DPR 3`,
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