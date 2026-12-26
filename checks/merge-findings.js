#!/usr/bin/env node
/**
 * Merge findings from all check scripts into a single findings.json.
 *
 * Each check script numbers its own findings from F-01, so a naive merge
 * produces duplicate ids. This script renumbers the merged list cleanly.
 *
 * Filtering of false positives is NOT automatic on purpose: a human must look
 * at each measured finding before it reaches the client. Use --exclude to drop
 * the ones that turned out to be fine.
 *
 * Usage:
 *   node checks/merge-findings.js --run runs/2026-12-18_acme
 *   node checks/merge-findings.js --run runs/2026-12-18_acme --exclude F-04,F-09
 *   node checks/merge-findings.js --run runs/2026-12-18_acme --dry-run
 *
 * Order of merging (defines the pre-renumber sequence):
 *   funnel → mobile-layout → touch-targets → a11y-contrast → perf
 * Funnel first because its findings sit closest to the money.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs, DEVICES } from './lib/cli.js';
import {
  renumberFindings,
  assignIds,
  writeFindings,
  summarize,
  priorityScore,
} from './lib/findings.js';

const CHECK_SCRIPTS = [
  'funnel',
  'mobile-layout',
  'touch-targets',
  'a11y-contrast',
  'perf',
];

const args = parseArgs(process.argv.slice(2), {
  run: { type: 'string', required: true },
  exclude: { type: 'string', default: '' },
  'dry-run': { type: 'boolean', default: false },
});

const runDir = isAbsolute(args.run) ? args.run : resolve(process.cwd(), args.run);
const rawDir = join(runDir, 'raw');

if (!existsSync(rawDir)) {
  console.error(`raw/ not found: ${rawDir}`);
  console.error('Run the check scripts first.');
  process.exit(1);
}

const excludeList = args.exclude
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// --- collect ---------------------------------------------------------------

const collected = [];
const perScript = [];

// Raw files are named `<script>-<device>.json`, so a single run holds one file
// per device. Every device is merged, not one fixed filename, otherwise the
// second device silently overwrites the first one's output.
//
// Device names are taken from DEVICES on purpose: a plain prefix match would
// also pick up side files such as `funnel-webkit-emu.steps.json` and report
// them as phantom devices.
for (const script of CHECK_SCRIPTS) {
  const matches = DEVICES.map((device) => `${script}-${device}.json`).filter(
    (name) => existsSync(join(rawDir, name))
  );

  if (matches.length === 0) {
    perScript.push({ script, count: 0, status: 'not run' });
    continue;
  }

  let count = 0;
  for (const name of matches) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(rawDir, name), 'utf8'));
    } catch (error) {
      perScript.push({
        script,
        count: 0,
        status: `parse error in ${name}: ${error.message}`,
      });
      continue;
    }

    const findings = parsed.findings ?? [];
    for (const f of findings) {
      // Keep the originating script for traceability.
      f.source_script = script;
      collected.push(f);
    }
    count += findings.length;
  }

  perScript.push({
    script,
    count,
    status: matches.length > 1 ? `ok (${matches.length} devices)` : 'ok',
  });
}

// --- renumber first --------------------------------------------------------

// Renumbering happens BEFORE exclusion so that --exclude works with the ids
// the user actually sees in the merge report and in findings.json. Each check
// script numbers its own output from F-01, so raw ids collide and are useless
// as filter keys.
renumberFindings(collected);

// --- exclude ---------------------------------------------------------------

const excluded = [];
const kept = collected.filter((f) => {
  if (excludeList.includes(f.id)) {
    excluded.push(f);
    return false;
  }
  return true;
});

assignIds(kept); // safety net for anything renumberFindings skipped

// --- write -----------------------------------------------------------------

if (args['dry-run']) {
  console.log('Dry run. Nothing written.\n');
} else {
  const { problems } = await writeFindings(
    join(runDir, 'findings.json'),
    kept,
    runDir
  );

  if (problems.length > 0) {
    console.error(`\nSchema problems after merge (${problems.length}):`);
    problems.forEach((p) => console.error(` - ${p}`));
  }
}

// --- report ----------------------------------------------------------------

const summary = summarize(kept);

const lines = [];
lines.push('='.repeat(64));
lines.push('MERGE REPORT');
lines.push('='.repeat(64));
lines.push('');
lines.push('Source scripts:');
for (const s of perScript) {
  lines.push(`  ${s.script.padEnd(16)} ${String(s.count).padStart(3)}  ${s.status}`);
}
lines.push('');
lines.push(`Collected:   ${collected.length}`);
lines.push(`Excluded:    ${excluded.length}`);
lines.push(`Merged:      ${kept.length}`);
lines.push('');

if (excluded.length > 0) {
  lines.push('Excluded findings (verify these were intentional):');
  for (const f of excluded) {
    lines.push(`  ${f.id} [${f.severity}] ${f.what_happened}`);
  }
  lines.push('');
}

lines.push('-'.repeat(64));
lines.push('TOP-10 AFTER MERGE');
lines.push('-'.repeat(64));
summary.top10.forEach((f, i) => {
  lines.push(
    ` ${String(i + 1).padStart(2)}. ${f.id} [${f.severity}] score=${priorityScore(f)} ` +
      `(${f.source_script}) ${f.what_happened}`
  );
});
lines.push('');

const top10Minor = summary.top10.filter((f) => f.severity === 'minor').length;
if (top10Minor > 3) {
  lines.push(
    `WARNING: top-10 contains ${top10Minor} minor findings (limit 3).`
  );
}

const hasBlocker = summary.by_severity.blocker > 0;
const blockerInTop = summary.top10.some((f) => f.severity === 'blocker');
if (hasBlocker && !blockerInTop) {
  lines.push('WARNING: blockers exist but none reached the top-10.');
}

lines.push('');
lines.push(
  `Acceptance: ${summary.acceptance.total_ok ? 'PASS' : 'FAIL'} ` +
    `(${kept.length}/20 total), ` +
    `${summary.acceptance.prioritized_ok ? 'PASS' : 'FAIL'} ` +
    `(${summary.acceptance.prioritized_count}/10 prioritized)`
);
lines.push('');

if (!args['dry-run']) {
  lines.push(`Written: ${join(runDir, 'findings.json')}`);
  lines.push('Next: node checks/validate-findings.js --run ' + args.run);
}

console.log(lines.join('\n'));