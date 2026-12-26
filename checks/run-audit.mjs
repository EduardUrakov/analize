#!/usr/bin/env node
/**
 * One-shot audit for the dashboard MVP.
 *
 * Turns a single URL into a complete run directory, in the same order a manual
 * run does:
 *
 *   targets.json → selected checks on selected devices → merge → validate →
 *   report.html → report.pdf → timing-log.json + incidents.md
 *
 * The checks themselves stay untouched: this script only calls them with the
 * common CLI arguments. The output directory keeps the run layout from
 * AGENTS.md §6, so a dashboard run and a hand-made run are the same artefact.
 *
 * Usage:
 *   node checks/run-audit.mjs --url https://example.com --out runs/2026-12-22_example-com
 *     [--checks layout,touch,a11y,perf,funnel]
 *     [--devices webkit-emu,chromium-emu]
 *     [--price-check true|false]
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/cli.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

const CHECK_SCRIPTS = {
  layout: 'mobile-layout.js',
  touch: 'touch-targets.js',
  a11y: 'a11y-contrast.js',
  perf: 'perf.js',
  funnel: 'funnel.js',
};

const ALLOWED_DEVICES = ['webkit-emu', 'chromium-emu'];

const DEVICE_NOTES = {
  'webkit-emu': 'webkit-emu (390×844, DPR 3, движок WebKit)',
  'chromium-emu': 'chromium-emu (412×915, DPR 3, движок Chromium)',
};

function fail(message) {
  console.error(`run-audit: ${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2), {
  url: { type: 'string', required: true },
  out: { type: 'string', required: true },
  checks: { type: 'string', default: 'layout,touch,a11y,perf,funnel' },
  devices: { type: 'string', default: 'webkit-emu,chromium-emu' },
  'price-check': { type: 'string', default: 'true' },
});

const checks = args.checks.split(',').map((s) => s.trim()).filter(Boolean);
const devices = args.devices.split(',').map((s) => s.trim()).filter(Boolean);

for (const check of checks) {
  if (!CHECK_SCRIPTS[check]) {
    fail(`unknown check "${check}". Allowed: ${Object.keys(CHECK_SCRIPTS).join(', ')}`);
  }
}
for (const device of devices) {
  if (!ALLOWED_DEVICES.includes(device)) {
    fail(`unknown device "${device}". Allowed: ${ALLOWED_DEVICES.join(', ')}`);
  }
}
if (checks.length === 0) fail('no checks selected');
if (devices.length === 0) fail('no devices selected');

let target;
try {
  target = new URL(args.url);
} catch {
  fail(`invalid --url: ${args.url}`);
}
if (target.protocol !== 'http:' && target.protocol !== 'https:') {
  fail('--url must be http or https');
}

const priceCheck = args['price-check'] !== 'false';

const outDir = isAbsolute(args.out) ? args.out : resolve(process.cwd(), args.out);
const runId = basename(outDir);
const hostname = target.hostname;

for (const dir of [outDir, join(outDir, 'raw'), join(outDir, 'screenshots')]) {
  mkdirSync(dir, { recursive: true });
}

// --- targets.json for a single page ---------------------------------------

const targets = {
  _comment: [
    `Автоматический прогон ${runId}: одна страница, выбранные проверки.`,
    'targets.json генерируется checks/run-audit.mjs из URL и не коммитится.',
  ],
  subscription: false,
  price_check: priceCheck,
  pages: [{ id: 'page', url: args.url, stage: 'landing' }],
  funnel_steps: [
    { order: 1, id: 'page', label: 'Страница', url: args.url, stage: 'landing' },
  ],
};

const targetsPath = join(outDir, 'targets.json');
writeFileSync(targetsPath, JSON.stringify(targets, null, 2), 'utf8');

// --- run selected checks --------------------------------------------------

function runNode(script, extra, label) {
  const result = spawnSync(process.execPath, [join(HERE, script), ...extra], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error(`\nrun-audit: ${label} exited with code ${result.status ?? 'signal'}`);
    return false;
  }
  return true;
}

const failed = [];
for (const device of devices) {
  for (const check of checks) {
    const ok = runNode(
      CHECK_SCRIPTS[check],
      ['--targets', targetsPath, '--out', outDir, '--device', device],
      `${check} (${device})`
    );
    if (!ok) failed.push(`${check} (${device})`);
  }
}

// --- merge ----------------------------------------------------------------

runNode('merge-findings.js', ['--run', outDir], 'merge-findings');

const findingsPath = join(outDir, 'findings.json');
if (!existsSync(findingsPath)) {
  fail('findings.json was not created: no check produced output');
}

// --- meta sections --------------------------------------------------------
// merge-findings.js preserves top-level keys it does not own, but on a fresh
// run directory there is nothing to preserve. Fill the manual sections so the
// rendered report has the same structure as a hand-made run.

const registry = JSON.parse(readFileSync(findingsPath, 'utf8'));
const deviceNotes = devices.map((d) => DEVICE_NOTES[d] ?? d).join(', ');

registry.run = runId;
registry.service = hostname;
registry.auditor = 'UX-аудит · автоматический прогон';
registry.platform_note = [
  `Все замеры получены в эмуляции мобильный профиль: ${deviceNotes}.`,
  'Реальный iPhone и реальный Android в этом прогоне не использовались, поэтому каждое значение несёт метку устройства.',
  'WebKit-эмуляция повторяет движок Safari, но не платформу iOS: системные элементы iOS, жесты и поведение WKWebView в ней не воспроизводятся.',
].join(' ');

registry.scenarios_coverage = {
  s1: {
    status: 'partial',
    reason:
      'Автоматические замеры одной страницы: вёрстка, тач-зоны, контраст, скорость, воронка. Ручное прохождение не выполнялось.',
  },
};
for (const id of ['s2', 's3', 's4', 's5', 's6', 's7', 's8', 's9']) {
  registry.scenarios_coverage[id] = {
    status: 'not_covered',
    reason: 'Ручной сценарий: автоматический прогон его не покрывает.',
  };
}

registry.not_covered = [
  'Ручные сценарии s2–s9: выбор тарифа, регистрация, оплата, выдача доступа, продление, отмена, Telegram-бот, поддержка. Автоматический прогон их не покрывает.',
  'Реальные устройства (iPhone, Android): только эмуляция движков webkit-emu и chromium-emu; iOS-специфика проверяется вручную по method/ios-manual-checklist.md.',
  'Полный Lighthouse-аудит и контраст текста на фоне с background-image не выполнялись.',
  'Формы на странице не отправлялись: автоматический прогон только читает страницу.',
];
if (!priceCheck) {
  registry.not_covered.push('Проверка цены на странице отключена (price_check=false).');
}
registry.hypotheses = [];

writeFileSync(findingsPath, JSON.stringify(registry, null, 2), 'utf8');

// --- validate and render --------------------------------------------------

const validated = runNode('validate-findings.js', ['--run', outDir], 'validate-findings');

const reportOk = runNode('render-report.js', ['--run', outDir], 'render-report');

let pdfOk = false;
if (reportOk) {
  pdfOk = runNode('render-pdf.js', ['--run', outDir], 'render-pdf');
}

// --- timing-log.json и incidents.md --------------------------------------

writeFileSync(
  join(outDir, 'timing-log.json'),
  JSON.stringify(
    {
      run: runId,
      status: 'not_collected',
      reason:
        'Автоматический прогон: ручное прохождение пути клиента не выполнялось. Машинные тайминги загрузки — в raw/perf-*.measurements.json.',
      path: [],
      checkpoints: null,
    },
    null,
    2
  ),
  'utf8'
);

writeFileSync(
  join(outDir, 'incidents.md'),
  [
    `# Incidents — ${hostname} — ${runId.slice(0, 10)}`,
    '',
    'Журнал срабатываний стоп-условий из `AGENTS.md` §2.',
    '',
    '## Итог',
    '',
    '- Инцидентов зафиксировано: 0',
    '- Влияют на приёмку: нет',
    '- Непройденные шаги из-за инцидентов: нет',
    '',
    'Автоматический прогон только читает страницы: формы не отправлялись, оплата не проводилась,',
    'данные на тестируемом сайте не создавались и не изменялись.',
    '',
  ].join('\n'),
  'utf8'
);

// --- summary --------------------------------------------------------------

let problems = 0;
const reportDataPath = join(outDir, 'report-data.json');
if (existsSync(reportDataPath)) {
  problems = JSON.parse(readFileSync(reportDataPath, 'utf8')).problems?.length ?? 0;
}

const findingsCount = registry.findings?.length ?? 0;
const bySeverity = registry.summary?.by_severity ?? {};

console.log('\n' + '='.repeat(64));
console.log('RUN AUDIT SUMMARY');
console.log('='.repeat(64));
console.log(`run:       ${runId}`);
console.log(`url:       ${args.url}`);
console.log(`checks:    ${checks.join(', ')}`);
console.log(`devices:   ${devices.join(', ')}`);
console.log(`findings:  ${findingsCount} (${JSON.stringify(bySeverity)})`);
console.log(`problems:  ${problems}`);
console.log(`report:    ${join(outDir, 'report.html')}`);
console.log(`pdf:       ${pdfOk ? join(outDir, 'report.pdf') : 'not built'}`);
if (failed.length) console.log(`failed:    ${failed.join('; ')}`);
if (!validated) console.log('validate:  schema problems reported above');

if (!reportOk || !pdfOk) {
  process.exitCode = 1;
}
