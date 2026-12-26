/**
 * Finding schema, validation and summary.
 *
 * `findings.json` is the single source of truth for a run.
 * The report is rendered from it, never written by hand.
 * See method/evidence-protocol.md for field semantics.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const SEVERITIES = ['blocker', 'major', 'minor'];
export const CLASSES = ['measured', 'judged'];
export const EFFORTS = ['S', 'M', 'L'];

/** stage_weight from method/severity-rubric.md §4 */
const STAGE_WEIGHT = {
  payment: 1.5,
  access: 1.2,
  bot: 1.2,
  cabinet: 1.1,
  landing: 1.0,
};

const EFFORT_WEIGHT = { S: 1, M: 2, L: 4 };

const REQUIRED_FIELDS = [
  'id',
  'scenario',
  'step',
  'what_happened',
  'expected',
  'device',
  'env',
  'severity',
  'class',
  'screenshot',
  'repro',
  'recommendation',
  'conversion_impact',
  'effort',
];

/**
 * Build a finding object with defaults filled in.
 * Scripts produce `class: 'measured'` findings; humans produce `judged`.
 *
 * @param {object} input
 */
export function makeFinding(input) {
  return {
    id: input.id,
    scenario: input.scenario,
    step: input.step,
    what_happened: input.what_happened,
    expected: input.expected ?? '',
    device: input.device,
    env: input.env,
    severity: input.severity,
    class: input.class ?? 'measured',
    stage: input.stage ?? 'landing',
    screenshot: input.screenshot ?? '',
    repro: input.repro ?? [],
    recommendation: input.recommendation,
    conversion_impact: input.conversion_impact ?? 1,
    effort: input.effort ?? 'S',
    metric: input.metric ?? null,
    note: input.note ?? '',
    related: input.related ?? null,
  };
}

/**
 * Validate one finding against the schema.
 * Returns a list of problem strings; empty array means valid.
 *
 * @param {object} finding
 * @param {string} [runDir] used to resolve relative screenshot paths
 * @returns {string[]}
 */
export function validateFinding(finding, runDir) {
  const problems = [];

  for (const field of REQUIRED_FIELDS) {
    if (finding[field] === undefined || finding[field] === null) {
      problems.push(`${finding.id ?? '<no-id>'}: missing field "${field}"`);
    }
  }

  if (finding.id && !/^F-\d{2,}$/.test(finding.id)) {
    problems.push(`${finding.id}: id must match F-NN`);
  }

  if (finding.severity && !SEVERITIES.includes(finding.severity)) {
    problems.push(`${finding.id}: invalid severity "${finding.severity}"`);
  }

  if (finding.class && !CLASSES.includes(finding.class)) {
    problems.push(`${finding.id}: invalid class "${finding.class}"`);
  }

  if (finding.effort && !EFFORTS.includes(finding.effort)) {
    problems.push(`${finding.id}: invalid effort "${finding.effort}"`);
  }

  if (
    typeof finding.conversion_impact === 'number' &&
    (finding.conversion_impact < 1 || finding.conversion_impact > 5)
  ) {
    problems.push(`${finding.id}: conversion_impact must be 1..5`);
  }

  // A measured finding must carry the number that justifies it.
  if (finding.class === 'measured' && !finding.metric) {
    problems.push(`${finding.id}: measured finding requires "metric"`);
  }

  // A judged finding must point at a screenshot.
  if (finding.class === 'judged' && !finding.screenshot) {
    problems.push(`${finding.id}: judged finding requires "screenshot"`);
  }

  if (finding.screenshot && runDir) {
    const shotPath = resolve(runDir, finding.screenshot);
    if (!existsSync(shotPath)) {
      problems.push(`${finding.id}: screenshot not found: ${finding.screenshot}`);
    }
  }

  return problems;
}

/**
 * priority_score = conversion_impact * stage_weight / effort_weight
 * @param {object} finding
 */
export function priorityScore(finding) {
  const stage = STAGE_WEIGHT[finding.stage] ?? 1.0;
  const effort = EFFORT_WEIGHT[finding.effort] ?? 1;
  const impact = finding.conversion_impact ?? 1;
  return Number(((impact * stage) / effort).toFixed(3));
}

/**
 * Aggregate findings for the report summary block.
 * @param {object[]} findings
 */
export function summarize(findings) {
  const bySeverity = { blocker: 0, major: 0, minor: 0 };
  const byClass = { measured: 0, judged: 0 };
  const byScenario = {};

  for (const f of findings) {
    if (bySeverity[f.severity] !== undefined) bySeverity[f.severity] += 1;
    if (byClass[f.class] !== undefined) byClass[f.class] += 1;
    byScenario[f.scenario] = (byScenario[f.scenario] ?? 0) + 1;
  }

  const prioritized = findings.filter((f) => f.severity !== 'minor').length;

  const top10 = [...findings]
    .map((f) => ({ ...f, priority_score: priorityScore(f) }))
    .sort((a, b) => b.priority_score - a.priority_score)
    .slice(0, 10);

  return {
    total: findings.length,
    by_severity: bySeverity,
    by_class: byClass,
    by_scenario: byScenario,
    prioritized_count: prioritized,
    acceptance: {
      min_total: 20,
      min_prioritized: 10,
      total: findings.length,
      prioritized_count: prioritized,
      total_ok: findings.length >= 20,
      prioritized_ok: prioritized >= 10,
    },
    top10,
  };
}

/**
 * Write the findings file plus its summary.
 * @param {string} findingsPath absolute path to findings.json
 * @param {object[]} findings
 * @param {string} runDir
 */
export async function writeFindings(findingsPath, findings, runDir) {
  const problems = findings.flatMap((f) => validateFinding(f, runDir));
  const summary = summarize(findings);

  // Preserve hand-written top-level sections such as platform_note,
  // scenarios_coverage, hypotheses and not_covered. merge-findings.js rewrites
  // this file on every run, so without this the next run would erase whatever
  // was filled in by hand between runs.
  const reserved = new Set(['generated_at', 'count', 'summary', 'findings']);
  let preserved = {};
  try {
    const existing = JSON.parse(await readFile(findingsPath, 'utf8'));
    for (const [key, value] of Object.entries(existing)) {
      if (!reserved.has(key)) preserved[key] = value;
    }
  } catch {
    // No previous file yet, or it is unreadable: nothing to preserve.
  }

  const payload = {
    ...preserved,
    generated_at: new Date().toISOString(),
    count: findings.length,
    summary,
    findings,
  };

  await writeFile(findingsPath, JSON.stringify(payload, null, 2), 'utf8');

  return { problems, summary };
}

/**
 * Read an existing findings file.
 * @param {string} findingsPath
 */
export async function readFindings(findingsPath) {
  const raw = await readFile(findingsPath, 'utf8');
  const parsed = JSON.parse(raw);
  return parsed.findings ?? [];
}

/**
 * Assign sequential ids to findings that lack them.
 *
 * NOTE: this only fills gaps. It does NOT fix duplicates, because each check
 * script numbers its own output starting from F-01. When merging results from
 * several scripts, call renumberFindings() instead.
 *
 * @param {object[]} findings
 */
export function assignIds(findings) {
  let counter = findings.reduce((max, f) => {
    const match = /^F-(\d+)$/.exec(f.id ?? '');
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);

  for (const f of findings) {
    if (!f.id || !/^F-\d+$/.test(f.id)) {
      counter += 1;
      f.id = `F-${String(counter).padStart(2, '0')}`;
    }
  }
  return findings;
}

/**
 * Force a clean sequential numbering over the whole list.
 *
 * Required when merging output from multiple check scripts: each of them
 * numbers its findings from F-01, so a naive merge produces duplicate ids.
 *
 * Order is preserved, so the caller controls the final ranking by the order
 * it pushes findings into the array.
 *
 * @param {object[]} findings
 */
export function renumberFindings(findings) {
  findings.forEach((f, index) => {
    f.id = `F-${String(index + 1).padStart(2, '0')}`;
  });
  return findings;
}

export { dirname };