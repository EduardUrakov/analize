#!/usr/bin/env node
/**
 * Mobile layout check.
 *
 * Detects deterministic layout defects on a mobile viewport:
 *   - horizontal overflow (page scrolls sideways)
 *   - elements rendered outside the viewport
 *   - text clipped by overflow:hidden
 *   - body text below the readability threshold
 *   - content hidden under a fixed header
 *   - interactive elements inside the bottom gesture zone
 *
 * Usage:
 *   node checks/mobile-layout.js --targets checks/targets.json --out runs/<run> --device chromium-emu
 *
 * iOS-specific geometry (safe-area insets, 100vh) is NOT covered here.
 * See method/ios-manual-checklist.md.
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

const MIN_BODY_FONT_PX = 12;
const BOTTOM_ZONE_PX = 44;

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
    step: `layout:${target.url}`,
    device,
    env,
    class: 'measured',
    stage: args.stage,
    repro: [
      `Открыть ${target.url}`,
      `Выставить вьюпорт ${args.width}x${args.height}`,
      'Смотреть вывод mobile-layout.json',
    ],
  };

  const page = await context.newPage();

  try {
    await gotoSettled(page, target.url);

    const result = await page.evaluate(
      ({ minFont, bottomZone }) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const isVisible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none') return false;
          if (style.visibility === 'hidden') return false;
          if (Number(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          // A collapsed box (1x1 px) is a visually-hidden or broken element,
          // not content. It also produced a false "clipped text" hit, because
          // scrollWidth of a 1px box is always larger than its clientWidth.
          return rect.width > 2 && rect.height > 2;
        };

        const horizontalOverflow = document.documentElement.scrollWidth - vw;

        // An element inside a fixed/sticky container is part of that container,
        // not content covered by it: the links of a sticky header sit inside
        // the header's own box. Checking only the element's own position
        // reported every header link as "hidden under the header".
        const fixedAncestorCache = new WeakMap();
        const hasFixedAncestor = (el) => {
          if (fixedAncestorCache.has(el)) return fixedAncestorCache.get(el);
          let node = el.parentElement;
          let result = false;
          while (node) {
            const pos = getComputedStyle(node).position;
            if (pos === 'fixed' || pos === 'sticky') {
              result = true;
              break;
            }
            node = node.parentElement;
          }
          fixedAncestorCache.set(el, result);
          return result;
        };

        // Fixed or sticky bars anchored to the top edge.
        //
        // Decorative overlays must be excluded. A full-viewport layer with
        // `pointer-events: none` and near-zero opacity covers nothing, but it
        // does produce a bounding box as tall as the viewport. Counting one as
        // a header makes every element on the page look covered by it.
        //
        // `visibility: hidden` is excluded for the same reason: a closed
        // off-canvas menu overlay is still `position: fixed` with a full
        // viewport box and a non-zero opacity, but it is not rendered at all,
        // so it hides nothing.
        const headerBottom = [...document.querySelectorAll('*')]
          .filter((el) => {
            const style = getComputedStyle(el);
            if (style.position !== 'fixed' && style.position !== 'sticky') {
              return false;
            }
            if (style.pointerEvents === 'none') return false;
            if (style.visibility === 'hidden') return false;
            if (parseFloat(style.opacity) < 0.5) return false;
            const rect = el.getBoundingClientRect();
            return rect.top <= 1 && rect.height > 20 && rect.width > vw * 0.6;
          })
          .reduce((max, el) => {
            const rect = el.getBoundingClientRect();
            return Math.max(max, rect.bottom);
          }, 0);

        const offscreen = [];
        const clipped = [];
        const tinyText = [];
        const coveredByHeader = [];

        for (const el of document.querySelectorAll('body *')) {
          if (!isVisible(el)) continue;

          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const tag = el.tagName.toLowerCase();
          const text = (el.textContent || '').trim().slice(0, 60);
          const isLeaf = el.children.length === 0;

          if (rect.right > vw + 2 && style.position !== 'fixed') {
            offscreen.push({
              tag,
              text,
              overflow_px: Math.round(rect.right - vw),
            });
          }

          const hasClip =
            style.overflow === 'hidden' || style.overflowX === 'hidden';
          if (hasClip && isLeaf && el.scrollWidth > el.clientWidth + 2) {
            clipped.push({
              tag,
              text,
              scroll_width: el.scrollWidth,
              client_width: el.clientWidth,
            });
          }

          const fontSize = parseFloat(style.fontSize);
          if (isLeaf && text.length > 3 && fontSize < minFont) {
            tinyText.push({ tag, text, font_size_px: fontSize });
          }

          if (
            headerBottom > 0 &&
            rect.top >= 0 &&
            rect.top < headerBottom - 4 &&
            rect.height > 10 &&
            isLeaf &&
            text.length > 3 &&
            style.position !== 'fixed' &&
            style.position !== 'sticky' &&
            !hasFixedAncestor(el)
          ) {
            coveredByHeader.push({
              tag,
              text,
              top_px: Math.round(rect.top),
              header_bottom_px: Math.round(headerBottom),
            });
          }
        }

        const nearBottomEdge = [];
        for (const el of document.querySelectorAll(
          'button, a, [role="button"], input, select'
        )) {
          if (!isVisible(el)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.height === 0) continue;
          const distance = vh - rect.bottom;
          if (distance >= 0 && distance < bottomZone) {
            nearBottomEdge.push({
              tag: el.tagName.toLowerCase(),
              text: (el.textContent || '').trim().slice(0, 40),
              distance_from_bottom_px: Math.round(distance),
            });
          }
        }

        const dedupe = (arr, key) => {
          const seen = new Set();
          return arr.filter((item) => {
            const k = key(item);
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        };

        return {
          viewport: { width: vw, height: vh },
          horizontal_overflow_px: horizontalOverflow,
          header_bottom_px: Math.round(headerBottom),
          offscreen: dedupe(offscreen, (i) => `${i.tag}|${i.text}|${i.overflow_px}`).slice(0, 15),
          clipped: dedupe(clipped, (i) => `${i.tag}|${i.text}`).slice(0, 15),
          tiny_text: dedupe(tinyText, (i) => `${i.tag}|${i.text}|${i.font_size_px}`).slice(0, 15),
          covered_by_header: dedupe(coveredByHeader, (i) => `${i.tag}|${i.text}`).slice(0, 15),
          near_bottom_edge: dedupe(nearBottomEdge, (i) => `${i.tag}|${i.text}`).slice(0, 10),
        };
      },
      { minFont: MIN_BODY_FONT_PX, bottomZone: BOTTOM_ZONE_PX }
    );

    const shotName = `layout-${target.id || target.url.replace(/\W+/g, '-')}-${device}.png`;
    await page.screenshot({ path: join(shotDir, shotName) });

    // Forward slash is used deliberately: findings.json travels between
    // machines, and path.join would emit backslashes on Windows.
    const withShot = { ...base, screenshot: `screenshots/${shotName}` };

    if (result.horizontal_overflow_px > 1) {
      const isSevere = result.horizontal_overflow_px > 40;
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `Страница уходит в горизонтальный скролл на ${result.horizontal_overflow_px}px`,
          expected: 'Документ не шире вьюпорта, горизонтального скролла нет',
          severity: isSevere ? 'blocker' : 'major',
          conversion_impact: isSevere ? 4 : 3,
          effort: 'M',
          metric: { horizontal_overflow_px: result.horizontal_overflow_px },
          recommendation:
            'Убрать источник лишней ширины: таблица тарифов, блок с фиксированной шириной или отсутствующий media-запрос',
        })
      );
    }

    if (result.offscreen.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.offscreen.length} элемент(ов) выводятся за пределами вьюпорта`,
          expected: 'Весь контент помещается в ширину экрана',
          severity: 'major',
          conversion_impact: 3,
          effort: 'M',
          metric: {
            offscreen_count: result.offscreen.length,
            items: result.offscreen,
          },
          recommendation: 'Ограничить ширину блоков и разрешить перенос строк',
        })
      );
    }

    if (result.clipped.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.clipped.length} элемент(ов) с обрезанным текстом из-за overflow:hidden`,
          expected: 'Текст либо помещается целиком, либо переносится',
          severity: 'major',
          conversion_impact: 2,
          effort: 'S',
          metric: { clipped_count: result.clipped.length, items: result.clipped },
          recommendation:
            'Заменить overflow:hidden на перенос строк или убрать фиксированную высоту блока',
        })
      );
    }

    if (result.tiny_text.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.tiny_text.length} текстовых элемента мельче ${MIN_BODY_FONT_PX}px`,
          expected: `Основной текст не мельче ${MIN_BODY_FONT_PX}px на мобильном`,
          severity: 'minor',
          conversion_impact: 2,
          effort: 'S',
          metric: { tiny_text_count: result.tiny_text.length, items: result.tiny_text },
          recommendation: 'Поднять размер основного текста до 14px и выше',
        })
      );
    }

    if (result.covered_by_header.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.covered_by_header.length} элемент(ов) скрыты под фиксированной шапкой`,
          expected: 'Контент не уходит под постоянно видимые элементы интерфейса',
          severity: 'major',
          conversion_impact: 3,
          effort: 'S',
          metric: {
            covered_count: result.covered_by_header.length,
            header_bottom_px: result.header_bottom_px,
            items: result.covered_by_header,
          },
          recommendation:
            'Добавить отступ сверху равный высоте шапки либо scroll-margin-top для якорных переходов',
        })
      );
    }

    if (result.near_bottom_edge.length > 0) {
      findings.push(
        makeFinding({
          ...withShot,
          what_happened: `${result.near_bottom_edge.length} интерактивных элемента ближе ${BOTTOM_ZONE_PX}px к нижнему краю экрана`,
          expected: 'Действия не попадают в системную зону жестовой навигации',
          severity: 'minor',
          conversion_impact: 2,
          effort: 'S',
          metric: {
            near_bottom_count: result.near_bottom_edge.length,
            items: result.near_bottom_edge,
          },
          recommendation: 'Добавить отступ снизу или вынести действия из нижней зоны экрана',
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

const findingsPath = join(outDir, `mobile-layout-${device}.json`);
const { problems, summary } = await writeFindings(
  findingsPath,
  findings,
  resolveOut(args.out, '')
);

writeFileSync(
  join(outDir, `mobile-layout-${device}.summary.txt`),
  [
    `device: ${device}`,
    `viewport: ${args.width}x${args.height} DPR 3`,
    `pages checked: ${pages.length}`,
    `findings: ${findings.length}`,
    `blocker: ${summary.by_severity.blocker}`,
    `major: ${summary.by_severity.major}`,
    `minor: ${summary.by_severity.minor}`,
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