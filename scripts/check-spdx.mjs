// SPDX-License-Identifier: MIT
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const exts = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const skipDirs = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.nx',
  '.git',
  '.snippets',
  'cache',
  '.astro',
  '.wrangler',
]);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skipDirs.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (exts.has(name.slice(name.lastIndexOf('.')))) yield full;
  }
}

const problems = [];
let checked = 0;
for (const file of walk(root)) {
  const rel = relative(root, file).split(sep).join('/');
  const head = readFileSync(file, 'utf8').split('\n').slice(0, 5).join('\n');
  const match = head.match(/SPDX-License-Identifier:\s*([A-Za-z0-9.\-+ ()]+)/);
  checked++;
  if (!match) {
    problems.push(`${rel}: missing SPDX-License-Identifier header`);
    continue;
  }
  const id = match[1].trim();
  if (id !== 'MIT') problems.push(`${rel}: unexpected licence "${id}" (expected MIT)`);
}

// The published package carries the root LICENSE, since npm packs only the package's folder.
const licence = readFileSync(join(root, 'LICENSE'), 'utf8');
let packages = 0;
for (const name of readdirSync(join(root, 'packages'))) {
  const manifest = join(root, 'packages', name, 'package.json');
  if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).private) continue;
  packages++;
  const copy = join(root, 'packages', name, 'LICENSE');
  if (!existsSync(copy)) problems.push(`packages/${name}: missing LICENSE (copy the root LICENSE)`);
  else if (readFileSync(copy, 'utf8') !== licence) {
    problems.push(`packages/${name}/LICENSE: differs from the root LICENSE`);
  }
}

if (problems.length) {
  console.error(`SPDX check failed (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`SPDX check passed (${checked} file(s), LICENSE in ${packages} package(s)).`);
