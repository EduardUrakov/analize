#!/usr/bin/env node
/**
 * Findings validator and acceptance checker.
 *
 * Reads findings.json from a run directory, validates every entry against
 * the schema, verifies that referenced screenshots exist and prints the
 * acceptance status required by the client brief.
 *
 * Usage:
 *   node checks/validate-findings.js --run runs/2026-12-18_acme-subscription
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs } from './lib/cli.js';
import { validateFinding, summarize, priorityScore } from './lib/findings.js';

const args = parseArgs(process.argv.slice(2), {
  run: { type: 'string', required: true },
  strict: { type: 'boolean', default: false },
});

const runDir = isAbsolute(args.run)
  ? args.run
  : resolve(process.cwd(), args.run);

const findingsPath = join(runDir, 'findings.json');

if (!existsSync(findingsPath)) {
  console.error(`findings.json not found: ${findingsPath}`);
  process.exit(1);
}

const parsed = JSON.parse(readFileSync(findingsPath, 'utf8'));
const findings = parsed.findings ?? [];

if (findings.length === 0) {
  console.error('findings.json contains no findings.');
  process.exit(1);
}

// --- schema validation ------------------------------------------------------
const problems = findings.flatMap((f) => validateFinding(f, runDir));

// Duplicate ids.
const idCounts = new Map();
for (const f of findings) {
  idCounts.set(f.id, (idCounts.get(f.id) ?? 0) + 1);
}
const duplicateIds = [...idCounts.entries()]
  .filter(([, count]) => count > 1)
  .map(([id]) => id);

for (const id of duplicateIds) {
  problems.push(`Duplicate id: ${id}`);
}

// --- summary ----------------------------------------------------------------
const summary = summarize(findings);

// Top-10 must not be dominated by cosmetics.
const top10Minor = summary.top10.filter((f) => f.severity === 'minor').length;
const top10BlockersMissing =
  summary.by_severity.blocker > 0 &&
  summary.top10.length > 0 &&
  !summary.top10.some((f) => f.severity === 'blocker');

// --- report -----------------------------------------------------------------
const lines = [];
lines.push('='.repeat(64));
lines.push('VALIDATION REPORT');
lines.push('='.repeat(64));
lines.push('');
lines.push(`Run directory: ${runDir}`);
lines.push(`Findings total: ${findings.length}`);
lines.push('');
lines.push('By severity:');
lines.push(`  blocker: ${summary.by_severity.blocker}`);
lines.push(`  major:   ${summary.by_severity.major}`);
lines.push(`  minor:   ${summary.by_severity.minor}`);
lines.push('');
lines.push('By class:');
lines.push(`  measured: ${summary.by_class.measured}`);
lines.push(`  judged:   ${summary.by_class.judged}`);
lines.push('');
lines.push('By scenario:');
for (const [scenario, count] of Object.entries(summary.by_scenario)) {
  lines.push(`  ${scenario}: ${count}`);
}
lines.push('');
lines.push('-'.repeat(64));
lines.push('ACCEPTANCE (from client brief)');
lines.push('-'.repeat(64));
lines.push(
  `  >= 20 findings:            ${summary.acceptance.total_ok ? 'PASS' : 'FAIL'} (${findings.length})`
);
lines.push(
  `  >= 10 prioritized:         ${summary.acceptance.prioritized_ok ? 'PASS' : 'FAIL'} (${summary.acceptance.prioritized_count})`
);
lines.push(
  `  screenshots referenced:    ${findings.filter((f) => f.screenshot).length}/${findings.length}`
);
lines.push(`  measured findings:        ${summary.by_class.measured}`);
lines.push('');
lines.push('-'.repeat(64));
lines.push('TOP-10 BY PRIORITY SCORE');
lines.push('-'.repeat(64));
summary.top10.forEach((f, index) => {
  lines.push(
    ` ${String(index + 1).padStart(2)}. [${f.severity}/${f.class}] ${f.id} ` +
      `score=${priorityScore(f)} ${f.effort} - ${f.what_happened}`
  );
});
lines.push('');

if (top10Minor > 3) {
  lines.push(
    `WARNING: top-10 contains ${top10Minor} minor findings (limit 3). ` +
      'The registry is likely padded with cosmetics.'
  );
}

if (top10BlockersMissing) {
  lines.push(
    'WARNING: blockers exist but none of them reached the top-10. ' +
      'All blockers must be in the top-10 per severity-rubric.md §4.'
  );
}

lines.push('');
lines.push('-'.repeat(64));
lines.push(`SCHEMA PROBLEMS: ${problems.length}`);
lines.push('-'.repeat(64));
for (const problem of problems) {
  lines.push(` - ${problem}`);
}
lines.push('');

console.log(lines.join('\n'));

if (problems.length > 0 || duplicateIds.length > 0) {
  process.exitCode = 1;
} else if (args.strict && !summary.acceptance.total_ok) {
  console.error('\n--strict: acceptance threshold not met.');
  process.exitCode = 1;
}