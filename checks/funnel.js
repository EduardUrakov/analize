#!/usr/bin/env node
/**
 * Funnel friction check.
 *
 * Walks the funnel step list and measures, per step:
 *   - load time
 *   - number of form fields the visitor must fill
 *   - number of distinct calls to action
 *   - whether a price is present in the visible text
 *   - whether renewal terms are mentioned
 *
 * The output is the factual base for the "client path with timing" section
 * of the report. It does not judge clarity, it counts friction.
 *
 * Usage:
 *   node checks/funnel.js --targets checks/targets.json --out runs/<run> --device chromium-emu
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

const PRICE_PATTERN = /\d[\s\d]{0,6}(₽|руб|рублей|\$|€|USD|EUR)/;
const RENEWAL_PATTERN =
  /(автопродление|автоматическое (списание|продление)|продлит|списан|списыван|ежемесячн|ежегодн|продлев)/i;

const args = parseArgs(process.argv.slice(2), {
  ...COMMON_ARGS,
  stage: { type: 'string', default: 'landing' },
});

const device = assertDevice(args.device);

const targetsRaw = JSON.parse(readFileSync(args.targets, 'utf8'));
const steps = targetsRaw.funnel_steps ?? [];

// Renewal checks apply to subscription products only. Set "subscription": false
// in targets.json for one-off services and lead forms.
const isSubscription = targetsRaw.subscription !== false;

// Price checks assume the page sells something with a price. On a portfolio or
// a content site the price pattern matches numbers that are not prices at all
// ("15 ч/нед × 800 ₽/ч" inside a case description), which produces findings
// about a product that does not exist on this page. Set "price_check": false
// in targets.json for such pages.
const priceCheck = targetsRaw.price_check !== false;

const outDir = resolveOut(args.out, 'raw');
const shotDir = resolveOut(args.out, 'screenshots');
await ensureDir(outDir);
await ensureDir(shotDir);

const env = `${args.width}x${args.height} · DPR 3 · ${device}`;
const findings = [];
const stepResults = [];

const { browser, context } = await createBrowser(device);

for (const step of steps) {
  const page = await context.newPage();

  try {
    const startedAt = new Date().toISOString();
    await gotoSettled(page, step.url);

    const result = await page.evaluate(
      ({ pricePattern, renewalPattern }) => {
        const isVisible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none') return false;
          if (style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const fields = [...document.querySelectorAll(
          'input:not([type="hidden"]), select, textarea'
        )].filter(isVisible);

        const requiredFields = fields.filter(
          (f) =>
            f.required ||
            f.getAttribute('aria-required') === 'true' ||
            f.closest('[class*="required"]') !== null
        );

        const actions = [...document.querySelectorAll(
          'button, a, [role="button"], input[type="submit"]'
        )].filter(isVisible);

        const actionLabels = actions.map((a) =>
          (a.textContent || a.value || a.getAttribute('aria-label') || '')
            .trim()
            .replace(/\s+/g, ' ')
            .toLowerCase()
        );

        const payActions = actionLabels.filter((label) =>
          /(оплат|купить|оформ|продлить|перейти к оплате|pay|checkout|buy|subscribe)/.test(
            label
          )
        );

        const bodyText = (document.body.innerText || '').slice(0, 20000);

        const priceMatch = bodyText.match(new RegExp(pricePattern, 'i'));
        const renewalMatch = bodyText.match(new RegExp(renewalPattern, 'i'));

        // Price visible without scrolling?
        let priceAboveFold = false;
        if (priceMatch) {
          const candidates = [...document.querySelectorAll('body *')].filter(
            (el) => {
              if (el.children.length > 0) return false;
              const rect = el.getBoundingClientRect();
              return (
                rect.top >= 0 &&
                rect.bottom <= window.innerHeight &&
                isVisible(el) &&
                new RegExp(pricePattern, 'i').test((el.textContent || '').trim())
              );
            }
          );
          priceAboveFold = candidates.length > 0;
        }

        return {
          title: document.title.slice(0, 80),
          fields_total: fields.length,
          fields_required: requiredFields.length,
          actions_total: actions.length,
          pay_actions: payActions.length,
          price_found: Boolean(priceMatch),
          price_above_fold: priceAboveFold,
          price_sample: priceMatch ? priceMatch[0] : null,
          renewal_mentioned: Boolean(renewalMatch),
          renewal_sample: renewalMatch ? renewalMatch[0] : null,
        };
      },
      { pricePattern: PRICE_PATTERN.source, renewalPattern: RENEWAL_PATTERN.source }
    );

    const loadMs = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      return nav ? Math.round(nav.loadEventEnd) : null;
    });

    const shotName = `funnel-${step.id || step.url.replace(/\W+/g, '-')}-${device}.png`;
    await page.screenshot({ path: join(shotDir, shotName) });

    stepResults.push({
      order: step.order ?? stepResults.length + 1,
      id: step.id ?? null,
      label: step.label ?? null,
      url: step.url,
      stage: step.stage ?? args.stage,
      load_ms: loadMs,
      ...result,
      // Forward slash: findings.json travels between machines.
      screenshot: `screenshots/${shotName}`,
      started_at: startedAt,
    });
  } catch (error) {
    stepResults.push({
      order: step.order ?? stepResults.length + 1,
      id: step.id ?? null,
      label: step.label ?? null,
      url: step.url,
      stage: step.stage ?? args.stage,
      error: String(error.message),
    });
  } finally {
    await page.close();
  }
}

await browser.close();

// --- findings ---------------------------------------------------------------

const paymentSteps = stepResults.filter((s) => s.stage === 'payment');
// Sum required fields across DISTINCT documents. A funnel may legitimately list
// the same page twice with different anchors ("/" and "/#contact"); the form on
// it is the same form, and counting it twice doubles the total.
const countedPages = new Set();
const totalFields = stepResults.reduce((sum, step) => {
  const page = String(step.url ?? '').split('#')[0];
  if (countedPages.has(page)) return sum;
  countedPages.add(page);
  return sum + (step.fields_required ?? 0);
}, 0);

for (const step of stepResults) {
  const base = {
    scenario: 'checks',
    step: `funnel:${step.label ?? step.url}`,
    device,
    env,
    class: 'measured',
    stage: step.stage ?? args.stage,
    screenshot: step.screenshot ?? '',
    repro: [
      `Открыть ${step.url}`,
      `Выставить вьюпорт ${args.width}x${args.height}`,
      'Смотреть вывод funnel.json',
    ],
  };

  if (step.error) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `Шаг не прошёл замер: ${step.error}`,
        expected: 'Шаг воронки открывается',
        severity: 'major',
        conversion_impact: 4,
        effort: 'S',
        metric: { error: step.error },
        recommendation: 'Проверить доступность шага воронки',
      })
    );
    continue;
  }

  // Too many required fields on a payment step is a hard conversion blocker.
  if (step.stage === 'payment' && step.fields_required > 4) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: `На шаге оплаты ${step.fields_required} обязательных полей`,
        expected: 'Не более 3 обязательных полей на шаге оплаты на мобильном',
        severity: 'major',
        conversion_impact: 4,
        effort: 'M',
        metric: {
          fields_required: step.fields_required,
          fields_total: step.fields_total,
        },
        recommendation: 'Сократить форму оплаты до имени карты и одного контактного поля',
      })
    );
  }

  // Renewal terms only matter for subscription products. On a one-off service
  // or a lead form there is nothing to renew.
  if (isSubscription && step.stage === 'payment' && !step.renewal_mentioned) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: 'На шаге оплаты не упоминается автопродление или периодичность списания',
        expected: 'Условия продления видны до нажатия кнопки оплаты',
        severity: 'major',
        conversion_impact: 4,
        effort: 'S',
        metric: { renewal_mentioned: step.renewal_mentioned },
        recommendation: 'Добавить строку о периодичности списания рядом с кнопкой оплаты',
      })
    );
  }

  if (priceCheck && step.stage === 'landing' && step.price_found && !step.price_above_fold) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: 'Цена есть на странице, но не видна без прокрутки',
        expected: 'Порядок цен виден на первом экране',
        severity: 'major',
        conversion_impact: 4,
        effort: 'S',
        metric: {
          price_sample: step.price_sample,
          price_above_fold: step.price_above_fold,
        },
        recommendation: 'Вывести цену или вилку цен на первый экран',
      })
    );
  }

  if (priceCheck && step.stage === 'landing' && !step.price_found) {
    findings.push(
      makeFinding({
        ...base,
        what_happened: 'Цена на лендинге не обнаружена в тексте страницы',
        expected: 'Порядок цен доступен до перехода к оплате',
        severity: 'major',
        conversion_impact: 4,
        effort: 'S',
        metric: { price_found: step.price_found },
        recommendation: 'Добавить цены в блок тарифов на лендинге',
        note: 'Проверка по текстовому совпадению: цена может быть в изображении или подгружаться скриптом',
      })
    );
  }
}

// Funnel-wide friction.
if (totalFields > 8) {
  findings.push(
    makeFinding({
      scenario: 'checks',
      step: 'funnel:aggregate',
      device,
      env,
      class: 'measured',
      stage: 'payment',
      what_happened: `Суммарно ${totalFields} обязательных полей на пути от лендинга до оплаты`,
      expected: 'Суммарно не более 5 обязательных полей на весь путь покупки',
      severity: 'major',
      conversion_impact: 4,
      effort: 'M',
      metric: {
        total_required_fields: totalFields,
        per_step: stepResults.map((s) => ({
          id: s.id,
          fields_required: s.fields_required,
        })),
      },
      recommendation: 'Сократить количество полей на каждом шаге и убрать дублирующиеся данные',
      repro: [
        'Пройти список funnel_steps из targets.json',
        'Смотреть агрегат в funnel.json',
      ],
    })
  );
}

assignIds(findings);

const findingsPath = join(outDir, `funnel-${device}.json`);
const { problems, summary } = await writeFindings(
  findingsPath,
  findings,
  resolveOut(args.out, '')
);

writeFileSync(
  join(outDir, `funnel-${device}.steps.json`),
  JSON.stringify({ device, steps: stepResults }, null, 2),
  'utf8'
);

writeFileSync(
  join(outDir, `funnel-${device}.summary.txt`),
  [
    `device: ${device}`,
    `funnel steps: ${steps.length}`,
    `total required fields: ${totalFields}`,
    `findings: ${findings.length}`,
    `blocker: ${summary.by_severity.blocker}`,
    `major: ${summary.by_severity.major}`,
    `minor: ${summary.by_severity.minor}`,
    '',
    'Per step:',
    ...stepResults.map(
      (s) =>
        ` ${s.order}. ${s.label ?? s.id} — fields ${s.fields_required ?? 'n/a'}, price ${s.price_found ? 'yes' : 'no'}, renewal ${s.renewal_mentioned ? 'yes' : 'no'}`
    ),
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