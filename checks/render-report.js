#!/usr/bin/env node
/**
 * Render a run report from the findings registry.
 *
 * The registry (findings.json) is the single source of truth; this script only
 * turns it into something a human reads. Two outputs:
 *
 *   report-data.json  grouped problems, machine readable
 *   report.html       the client-facing document
 *
 * Grouping matters: one problem seen on five pages across two devices produces
 * ten registry entries. Reporting ten problems would inflate the finding count
 * by the number of pages, so entries are folded into one problem with the
 * occurrences listed inside it.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from './lib/cli.js';

const SEVERITY_ORDER = { blocker: 0, major: 1, minor: 2 };

const args = parseArgs(process.argv.slice(2), {
  run: { type: 'string', required: true },
});

const runDir = args.run;
const registryPath = join(runDir, 'findings.json');

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, 'utf8'));
} catch (error) {
  console.error(`Cannot read ${registryPath}: ${error.message}`);
  process.exit(1);
}

const findings = registry.findings ?? [];

// --- url extraction --------------------------------------------------------

// `step` carries either a url ("touch:https://site/#contact") or a human step
// name ("funnel:Лендинг"). Fall back to the first url mentioned in repro.
//
// The anchor is kept on purpose: "/#contact" and "/#pricing" are different
// places on the same document, and folding them together makes five sections
// of a landing page look like one measurement.
function urlOf(finding) {
  const tail = String(finding.step ?? '').split(':').slice(1).join(':');
  if (/^https?:\/\//.test(tail)) return tail;
  for (const line of finding.repro ?? []) {
    const match = String(line).match(/https?:\/\/\S+/);
    if (match) return match[0];
  }
  return '(unknown)';
}

// Document means the page without its anchor: "/#contact" and "/#pricing" are
// the same document even though they are different places to land on.
const documentOf = (url) => String(url).split('#')[0];

// --- grouping --------------------------------------------------------------

// Numbers are part of the measurement, not part of the problem statement:
// "62 elements under 44x44" and "28 elements under 44x44" are the same defect
// on two pages. Fold them together and keep the numbers per occurrence.
function problemKey(finding) {
  const text = String(finding.what_happened ?? '').replace(/\d+/g, 'N');
  return `${finding.source_script ?? '?'}::${text}`;
}

const groups = new Map();

for (const finding of findings) {
  const key = problemKey(finding);
  if (!groups.has(key)) {
    groups.set(key, {
      key,
      source_script: finding.source_script ?? null,
      what_happened: String(finding.what_happened ?? '').replace(/\d+/g, 'N'),
      expected: finding.expected ?? '',
      recommendation: finding.recommendation ?? '',
      severity: 'minor',
      conversion_impact: 1,
      effort: finding.effort ?? 'S',
      stage: finding.stage ?? 'landing',
      occurrences: [],
    });
  }

  const group = groups.get(key);

  // Worst severity and highest impact win: the group is only as harmless as
  // its least comfortable occurrence.
  if (SEVERITY_ORDER[finding.severity] < SEVERITY_ORDER[group.severity]) {
    group.severity = finding.severity;
  }
  group.conversion_impact = Math.max(group.conversion_impact, finding.conversion_impact ?? 1);
  group.occurrences.push({
    url: urlOf(finding),
    device: finding.device,
    env: finding.env,
    detail: finding.what_happened,
    severity: finding.severity,
    screenshot: finding.screenshot ?? '',
    metric: finding.metric ?? null,
    id: finding.id,
  });
}

const EFFORT_WEIGHT = { S: 1, M: 2, L: 4 };
const STAGE_WEIGHT = { payment: 1.5, bot: 1.2, cabinet: 1.1, landing: 1.0 };

const problems = [...groups.values()]
  .map((group) => {
    const effortWeight = EFFORT_WEIGHT[group.effort] ?? 1;
    const stageWeight = STAGE_WEIGHT[group.stage] ?? 1.0;
    return {
      ...group,
      occurrences: group.occurrences.sort(
        (a, b) => a.url.localeCompare(b.url) || String(a.device).localeCompare(String(b.device))
      ),
      places: [...new Set(group.occurrences.map((o) => o.url))].length,
      documents: [...new Set(group.occurrences.map((o) => documentOf(o.url)))].length,
      devices: [...new Set(group.occurrences.map((o) => o.device))].sort(),
      priority_score: Math.round(
        ((group.conversion_impact * stageWeight) / effortWeight) * 10
      ) / 10,
    };
  })
  .sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      b.priority_score - a.priority_score ||
      b.occurrences.length - a.occurrences.length
  );

// --- machine readable output ----------------------------------------------

// The registry template calls this field "client"; accept both so a run copied
// from the template renders with a title instead of a placeholder.
const serviceName = registry.service ?? registry.client ?? null;

const reportData = {
  generated_at: new Date().toISOString(),
  service: serviceName,
  run: runDir,
  totals: {
    registry_findings: findings.length,
    distinct_problems: problems.length,
    by_severity: problems.reduce((acc, p) => {
      acc[p.severity] = (acc[p.severity] ?? 0) + 1;
      return acc;
    }, {}),
  },
  platform_note: registry.platform_note ?? null,
  scenarios_coverage: registry.scenarios_coverage ?? null,
  not_covered: registry.not_covered ?? null,
  hypotheses: registry.hypotheses ?? null,
  problems,
};

writeFileSync(
  join(runDir, 'report-data.json'),
  JSON.stringify(reportData, null, 2),
  'utf8'
);

// --- html ------------------------------------------------------------------

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const SEV_LABEL = { blocker: 'Блокер', major: 'Существенно', minor: 'Незначительно' };

const scenarioLabels = {
  s1: 's1 · Лендинг, первый визит',
  s2: 's2 · Выбор тарифа до оплаты',
  s3: 's3 · Регистрация и вход',
  s4: 's4 · Оплата и промокод',
  s5: 's5 · Выдача доступа',
  s6: 's6 · Продление',
  s7: 's7 · Отмена и возврат',
  s8: 's8 · Telegram-бот',
  s9: 's9 · Поддержка',
};

function scenarioRows() {
  const coverage = reportData.scenarios_coverage ?? {};
  return Object.entries(scenarioLabels)
    .map(([id, label]) => {
      const entry = coverage[id];
      const status = typeof entry === 'string' ? entry : entry?.status ?? 'not_covered';
      const reason = typeof entry === 'object' ? entry?.reason ?? '' : '';
      const cls = status === 'completed' ? 'ok' : status === 'partial' ? 'warn' : 'na';
      const mark = status === 'completed' ? '✓' : status === 'partial' ? '◐' : '—';
      return `<tr><td>${esc(label)}</td><td class="st ${cls}">${mark} ${esc(status)}</td><td class="reason">${esc(reason)}</td></tr>`;
    })
    .join('\n');
}

function problemCard(problem, index) {
  const shots = [...new Set(problem.occurrences.map((o) => o.screenshot).filter(Boolean))];
  const metrics = problem.occurrences
    .map((o) => (o.metric ? `<code>${esc(JSON.stringify(o.metric))}</code>` : ''))
    .filter(Boolean);

  return `
  <article class="card sev-${esc(problem.severity)}">
    <div class="card-head">
      <span class="idx">#${index + 1}</span>
      <span class="sev sev-${esc(problem.severity)}">${esc(SEV_LABEL[problem.severity] ?? problem.severity)}</span>
      <span class="meta">score ${esc(problem.priority_score)} · ${esc(problem.effort)} · impact ${esc(problem.conversion_impact)}/5</span>
    </div>
    <h3>${esc(problem.what_happened)}</h3>
    <p class="expected"><b>Ожидалось:</b> ${esc(problem.expected)}</p>
    <p class="rec"><b>Рекомендация:</b> ${esc(problem.recommendation)}</p>

    <table class="occ">
      <thead><tr><th>Страница</th><th>Устройство</th><th>Замер</th><th>Класс</th></tr></thead>
      <tbody>
        ${problem.occurrences
          .map(
            (o) => `<tr>
              <td><code>${esc(o.url)}</code></td>
              <td><span class="dev">${esc(o.device)}</span></td>
              <td>${esc(o.detail)}</td>
              <td><span class="sev sev-${esc(o.severity)}">${esc(o.severity)}</span></td>
            </tr>`
          )
          .join('\n')}
      </tbody>
    </table>

    ${metrics.length ? `<details><summary>Метрики (${metrics.length})</summary><div class="metrics">${metrics.join('')}</div></details>` : ''}

    ${
      shots.length
        ? `<details><summary>Скриншоты (${shots.length})</summary><div class="shots">
             ${shots
               .map(
                 (s) =>
                   `<figure><a href="${esc(s)}" target="_blank"><img src="${esc(s)}" alt="${esc(s)}" loading="lazy"></a><figcaption>${esc(s.split('/').pop())}</figcaption></figure>`
               )
               .join('\n')}
           </div></details>`
        : ''
    }
  </article>`;
}

// platform_note is a free string in a hand-written registry and a structured
// object when the run was copied from templates/run/findings.json. Render both.
function platformNoteText(note) {
  if (!note) return '';
  if (typeof note === 'string') return note;

  const parts = [];
  for (const [key, value] of Object.entries(note)) {
    if (key.startsWith('_')) continue;
    if (Array.isArray(value)) {
      if (value.length) parts.push(`${key}: ${value.join('; ')}`);
    } else if (value !== null && value !== undefined && value !== '') {
      parts.push(`${key}: ${value}`);
    }
  }
  return parts.join('. ');
}

const platformNoteHtml = platformNoteText(reportData.platform_note);
const platformNote = platformNoteHtml
  ? `<section class="note"><h2>Платформенная оговорка</h2><p>${esc(platformNoteHtml)}</p></section>`
  : '';

const notCovered = reportData.not_covered?.length
  ? `<section><h2>Не покрыто</h2><ul>${reportData.not_covered
      .map((item) => `<li>${esc(typeof item === 'string' ? item : item.text ?? JSON.stringify(item))}</li>`)
      .join('')}</ul></section>`
  : '';

const hypotheses = reportData.hypotheses?.length
  ? `<section><h2>Гипотезы, требующие проверки вручную</h2><ul>${reportData.hypotheses
      .map((h) => `<li>${esc(typeof h === 'string' ? h : h.text ?? JSON.stringify(h))}</li>`)
      .join('')}</ul></section>`
  : '';

const summary = registry.summary ?? {};

const html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Отчёт UX-аудита — ${esc(reportData.service ?? runDir)}</title>
<style>
  :root {
    --bg: #ffffff; --fg: #16181d; --muted: #5d6470; --line: #e3e6ea;
    --blocker: #b3261e; --major: #a35a00; --minor: #3f6d3f; --accent: #1a4d8f;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 40px 24px 80px; }
  header.top { border-bottom: 2px solid var(--fg); padding-bottom: 20px; margin-bottom: 32px; }
  .kicker { text-transform: uppercase; letter-spacing: .09em; font-size: 12px; color: var(--muted); }
  h1 { font-size: 30px; line-height: 1.2; margin: 8px 0 6px; }
  .sub { color: var(--muted); font-size: 14px; }
  h2 { font-size: 20px; margin: 44px 0 14px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
  h3 { font-size: 16px; margin: 0 0 10px; line-height: 1.35; }
  .tiles { display: flex; flex-wrap: wrap; gap: 12px; margin: 20px 0 8px; }
  .tile { border: 1px solid var(--line); border-radius: 8px; padding: 14px 18px; min-width: 132px; }
  .tile .n { font-size: 26px; font-weight: 600; line-height: 1.1; }
  .tile .l { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
  .note { background: #f7f8fa; border-left: 3px solid var(--accent); padding: 14px 18px; border-radius: 0 8px 8px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); font-weight: 600; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
  .st.ok { color: var(--minor); } .st.warn { color: var(--major); } .st.na { color: var(--muted); }
  .reason { color: var(--muted); font-size: 13px; }
  .card { border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px; margin: 16px 0; }
  .card.sev-blocker { border-left: 4px solid var(--blocker); }
  .card.sev-major { border-left: 4px solid var(--major); }
  .card.sev-minor { border-left: 4px solid var(--minor); }
  .card-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
  .idx { font-size: 12px; color: var(--muted); font-weight: 600; }
  .meta { font-size: 12px; color: var(--muted); margin-left: auto; }
  .sev { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; padding: 2px 8px; border-radius: 999px; color: #fff; }
  .sev-blocker { background: var(--blocker); } .sev-major { background: var(--major); } .sev-minor { background: var(--minor); }
  .expected, .rec { margin: 6px 0; font-size: 14px; }
  .occ { margin: 14px 0 4px; }
  .dev { font-size: 12px; background: #eef1f5; padding: 2px 6px; border-radius: 4px; }
  details { margin-top: 10px; }
  summary { cursor: pointer; font-size: 13px; color: var(--accent); }
  .metrics { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
  .metrics code { background: #f7f8fa; padding: 6px 8px; border-radius: 4px; display: block; overflow-x: auto; }
  .shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px; margin-top: 12px; }
  .shots figure { margin: 0; }
  .shots img { width: 100%; border: 1px solid var(--line); border-radius: 6px; display: block; }
  .shots figcaption { font-size: 11px; color: var(--muted); margin-top: 4px; word-break: break-all; }
  footer { margin-top: 56px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 13px; }
  @media print { details { open: true; } .shots { grid-template-columns: repeat(3, 1fr); } }
</style>
</head>
<body>
<div class="wrap">

<header class="top">
  <div class="kicker">UX-аудит · пилотный прогон</div>
  <h1>${esc(reportData.service ?? 'Без имени сервиса')}</h1>
  <div class="sub">Каталог прогона <code>${esc(runDir)}</code> · сформировано ${esc(reportData.generated_at.slice(0, 19).replace('T', ' '))} UTC</div>
</header>

<div class="tiles">
  <div class="tile"><div class="n">${esc(reportData.totals.distinct_problems)}</div><div class="l">Уникальных проблем</div></div>
  <div class="tile"><div class="n">${esc(reportData.totals.registry_findings)}</div><div class="l">Записей в реестре</div></div>
  <div class="tile"><div class="n">${esc(reportData.totals.by_severity.blocker ?? 0)}</div><div class="l">Блокеров</div></div>
  <div class="tile"><div class="n">${esc(reportData.totals.by_severity.major ?? 0)}</div><div class="l">Существенных</div></div>
  <div class="tile"><div class="n">${esc(reportData.totals.by_severity.minor ?? 0)}</div><div class="l">Незначительных</div></div>
</div>
<p class="sub">Записей в реестре больше, чем проблем: одна проблема на разных страницах и устройствах даёт отдельную запись. Отчёт показывает проблемы, реестр — все замеры.</p>

${platformNote}

<h2>Покрытие сценариев</h2>
<table>
  <thead><tr><th>Сценарий</th><th>Статус</th><th>Почему</th></tr></thead>
  <tbody>
${scenarioRows()}
  </tbody>
</table>

<h2>Проблемы (${problems.length})</h2>
${problems.map(problemCard).join('\n')}

${notCovered}
${hypotheses}

<footer>
  Отчёт отрендерен из <code>findings.json</code> скриптом <code>checks/render-report.js</code>.
  Каждый замер принадлежит указанному устройству-профилю; значения, полученные в эмуляции,
  не следует выдавать за замеры на реальном устройстве.
</footer>

</div>
</body>
</html>
`;

writeFileSync(join(runDir, 'report.html'), html, 'utf8');

// --- console report --------------------------------------------------------

console.log(`Service:        ${reportData.service ?? '(not set)'}`);
console.log(`Registry:       ${findings.length} findings`);
console.log(`Distinct:       ${problems.length} problems`);
console.log(`By severity:    ${JSON.stringify(reportData.totals.by_severity)}`);
console.log('');
console.log('TOP PROBLEMS');
problems.slice(0, 10).forEach((p, i) => {
  console.log(
    `  ${i + 1}. [${p.severity}] score=${p.priority_score} ${p.occurrences.length}x ` +
      `(${p.documents} docs / ${p.places} places, ${p.devices.length} devices) :: ${p.what_happened}`
  );
});
console.log('');
console.log(`Written: ${join(runDir, 'report-data.json')}`);
console.log(`Written: ${join(runDir, 'report.html')}`);