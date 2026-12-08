// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const allowed = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'CC-BY-4.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);

function isAllowed(expression) {
  const expr = expression.trim().replace(/^\((.*)\)$/, '$1');
  return expr.split(/\s+OR\s+/i).some((alt) =>
    alt
      .replace(/[()]/g, '')
      .split(/\s+AND\s+/i)
      .every((id) => allowed.has(id.trim())),
  );
}

const packagesDir = join(root, 'packages');
const hasPackages =
  existsSync(packagesDir) &&
  readdirSync(packagesDir).some((d) => existsSync(join(packagesDir, d, 'package.json')));
if (!hasPackages) {
  console.log('Licence check passed (no published packages yet).');
  process.exit(0);
}

let raw;
try {
  raw = execFileSync('pnpm', ['--filter', './packages/*', 'licenses', 'list', '--prod', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (err) {
  const out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  if (/No licenses in packages found/i.test(out)) {
    console.log('Licence check passed (no production dependencies).');
    process.exit(0);
  }
  console.error(out || err);
  process.exit(1);
}

const byLicence = raw.trim() ? JSON.parse(raw) : {};
const offenders = [];
for (const [licence, pkgs] of Object.entries(byLicence)) {
  if (isAllowed(licence)) continue;
  for (const p of pkgs) offenders.push(`${p.name}@${(p.versions ?? []).join(',')} (${licence})`);
}

if (offenders.length) {
  console.error(
    `Licence check failed: production dependencies with licences not on the allowlist:\n  ${offenders.join('\n  ')}`,
  );
  process.exit(1);
}
const count = Object.values(byLicence).reduce((n, pkgs) => n + pkgs.length, 0);
console.log(`Licence check passed (${count} production dependenc${count === 1 ? 'y' : 'ies'}).`);
