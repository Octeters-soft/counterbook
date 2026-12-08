// SPDX-License-Identifier: MIT
/*
 * Coverage per part: runs each package's tests with V8 coverage over its own `src`, then
 * prints lines and branches against the thresholds: 90% for ledger and accounting, 80% for the others. `--enforce` exits non-zero
 * when a package is below its threshold. Run `pnpm build` first (packages test against each
 * other's builds). Reports land in each package's `coverage/` folder.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const enforce = process.argv.includes('--enforce');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const STRICT = new Set(['@counterbook/ledger', '@counterbook/accounting']);

const packages = readdirSync(join(root, 'packages'))
  .map((dir) => join(root, 'packages', dir))
  .filter((dir) => existsSync(join(dir, 'package.json')))
  .map((dir) => ({ dir, manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }))
  .filter(({ manifest }) => manifest.name.startsWith('@counterbook/') && manifest.scripts?.test)
  .filter(({ dir }) => only.length === 0 || only.some((o) => dir.endsWith(`/${o}`)));

const rows = [];
let failed = false;
for (const { dir, manifest } of packages) {
  const run = spawnSync(
    'pnpm',
    [
      'exec',
      'vitest',
      'run',
      '--coverage.enabled',
      '--coverage.provider=v8',
      '--coverage.include=src/**',
      '--coverage.reporter=json-summary',
      '--coverage.reporter=text',
      '--coverage.reportsDirectory=coverage',
    ],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const threshold = STRICT.has(manifest.name) ? 90 : 80;
  const summaryFile = join(dir, 'coverage', 'coverage-summary.json');
  if (run.status !== 0 || !existsSync(summaryFile)) {
    console.error(`${manifest.name}: tests failed\n${run.stdout}\n${run.stderr}`);
    rows.push({ name: manifest.name, lines: NaN, branches: NaN, threshold });
    failed = true;
    continue;
  }
  const { total } = JSON.parse(readFileSync(summaryFile, 'utf8'));
  // A package of re-exports (the umbrella) has a handful of statements and no branches.
  // Its behaviour is the packages it wraps, which are measured on their own.
  const facade = total.statements.total < 20 && total.branches.total === 0;
  rows.push({
    name: manifest.name,
    lines: total.lines.pct,
    branches: total.branches.pct,
    threshold,
    facade,
  });
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${pad('Package', 28)}${pad('Lines', 9)}${pad('Branches', 10)}Target`);
for (const r of rows) {
  const ok = r.facade || (r.lines >= r.threshold && r.branches >= r.threshold);
  if (!ok) failed = failed || enforce;
  console.log(
    `${pad(r.name, 28)}${pad(`${r.lines.toFixed(1)}%`, 9)}${pad(`${r.branches.toFixed(1)}%`, 10)}` +
      `${r.facade ? 're-exports' : `${String(r.threshold)}%${ok ? '' : '  below'}`}`,
  );
}
if (failed) process.exit(1);
