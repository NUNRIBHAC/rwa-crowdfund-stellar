#!/usr/bin/env node
// Dependency-audit gate with a documented, expiring exception list.
//
// `npm audit --audit-level=high` fails the build on any advisory at or above
// the level, including ones with no upstream fix. That forces a choice between
// a permanently red pipeline and silently lowering the level. This gate keeps
// the level: it fails on every advisory at or above `--level` that is not named
// in the allowlist file, and it fails outright when the allowlist's review date
// has passed, so an exception cannot outlive its review.
//
// Usage:
//   node scripts/audit-gate.mjs --prefix portal --level high \
//     --allowlist security/audit-exceptions.portal.json
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ORDER = ['info', 'low', 'moderate', 'high', 'critical'];

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const prefix = arg('prefix', '.');
const level = arg('level', 'high');
const allowlistPath = arg('allowlist');
if (!ORDER.includes(level)) {
  console.error(`audit-gate: unknown level "${level}" (use one of ${ORDER.join(', ')})`);
  process.exit(2);
}
const floor = ORDER.indexOf(level);

let allowlist = { advisories: {} };
if (allowlistPath) {
  allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  const reviewBy = allowlist.review_by;
  if (!reviewBy || Number.isNaN(Date.parse(reviewBy))) {
    console.error(`audit-gate: ${allowlistPath} has no valid review_by date`);
    process.exit(2);
  }
  if (Date.parse(reviewBy) < Date.now()) {
    console.error(`audit-gate: the exception list expired on ${reviewBy}; re-review it before building`);
    process.exit(1);
  }
}

const audit = spawnSync('npm', ['audit', '--json', '--prefix', prefix], { encoding: 'utf8' });
let report;
try {
  report = JSON.parse(audit.stdout || '{}');
} catch {
  console.error('audit-gate: npm audit did not return JSON');
  console.error((audit.stderr || audit.stdout || '').slice(0, 2000));
  process.exit(2);
}
if (!report.vulnerabilities) {
  console.error('audit-gate: npm audit report has no vulnerabilities field');
  console.error((audit.stderr || '').slice(0, 2000));
  process.exit(2);
}

// npm reports a package entry whose severity is the aggregate of its own
// advisories plus its vulnerable dependencies. The exception list names
// advisories (GHSA ids), so an entry at or above the level is covered only when
// every advisory it carries is listed. Entries that are merely parents of a
// vulnerable dependency carry no advisories of their own (their `via` is a list
// of package names); they are covered by the child that does carry them.
const violations = [];
const allowed = new Map();
for (const [name, entry] of Object.entries(report.vulnerabilities)) {
  if (ORDER.indexOf(entry.severity) < floor) continue;
  const advisories = (entry.via ?? []).filter((via) => typeof via === 'object' && via?.url);
  if (!advisories.length) continue;
  const unlisted = advisories.filter((via) => !allowlist.advisories?.[String(via.url).split('/').pop()]);
  for (const via of advisories) {
    const id = String(via.url).split('/').pop();
    if (allowlist.advisories?.[id]) allowed.set(id, { id, severity: entry.severity, range: via.range, title: via.title });
  }
  if (unlisted.length) {
    for (const via of unlisted) {
      violations.push({ name, id: String(via.url).split('/').pop(), severity: entry.severity, range: via.range, title: via.title });
    }
  }
}

for (const advisory of allowed.values()) {
  console.log(`allowlisted ${advisory.severity}: ${advisory.id} (${advisory.range}) - ${advisory.title}`);
}
const reported = new Set(
  Object.values(report.vulnerabilities).flatMap((entry) =>
    (entry.via ?? []).filter((v) => typeof v === 'object' && v?.url).map((v) => String(v.url).split('/').pop()),
  ),
);
const stale = Object.keys(allowlist.advisories ?? {}).filter((id) => !reported.has(id));
for (const id of stale) console.log(`note: ${id} is allowlisted but no longer reported; drop the entry`);

if (violations.length) {
  console.error(`\naudit-gate: ${violations.length} advisory(ies) at or above "${level}" are not in the exception list:`);
  for (const advisory of violations) console.error(`  ${advisory.severity}\t${advisory.name}\t${advisory.id}\t${advisory.range}\t${advisory.title}`);
  process.exit(1);
}
console.log(`\naudit-gate: no unallowlisted advisory at or above "${level}"`);
