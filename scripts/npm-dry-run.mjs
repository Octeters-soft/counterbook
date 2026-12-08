// SPDX-License-Identifier: MIT
/*
 * The public npm dry run: asks npm for a dry-run publish of the bundled `counterbook` package
 * (scripts/bundle.mjs) to the public registry. Nothing is uploaded and no npm login is needed.
 * Run `pnpm build && pnpm bundle` first.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NPM = 'https://registry.npmjs.org/';
const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = join(root, 'packages', 'counterbook', 'pkg');
const problems = [];

if (!existsSync(join(bundle, 'package.json'))) {
  console.error('No bundle. Run `pnpm build && pnpm bundle` first.');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(bundle, 'package.json'), 'utf8'));
if (JSON.stringify(manifest).includes('workspace:')) {
  problems.push('package.json still contains "workspace:"');
}
if (manifest.publishConfig?.access !== 'public')
  problems.push('publishConfig.access is not public');

const tag = /-([a-z]+)\./.exec(manifest.version)?.[1] ?? 'latest';
const npm = spawnSync(
  'npm',
  ['publish', '--dry-run', '--json', '--registry', NPM, '--access', 'public', '--tag', tag],
  { cwd: bundle, encoding: 'utf8' },
);
if (npm.status !== 0) {
  problems.push(`npm refused the dry run\n${npm.stderr.trim()}`);
} else {
  // npm names the registry it would publish to; a publishConfig pointing elsewhere shows.
  const target = /Publishing to (\S+)/.exec(npm.stderr)?.[1];
  if (target !== NPM) problems.push(`npm would publish to ${String(target)}, not ${NPM}`);
  const result = JSON.parse(npm.stdout.slice(npm.stdout.indexOf('{')));
  const summary = result[manifest.name] ?? result;
  if (summary.name !== manifest.name || summary.version !== manifest.version) {
    problems.push(`npm reports ${summary.name}@${summary.version}`);
  }
  const files = (summary.files ?? []).map((f) => f.path);
  for (const required of ['package.json', 'README.md', 'LICENSE']) {
    if (!files.includes(required)) problems.push(`npm would omit ${required}`);
  }
  console.log(
    `${manifest.name}@${manifest.version} (${tag}): ${String(files.length)} files, ` +
      `${String(Math.round((summary.unpackedSize ?? 0) / 1024))} kB unpacked`,
  );
}

if (problems.length) {
  console.error(`\nnpm dry run failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`\nnpm dry run passed (registry ${NPM}).`);
