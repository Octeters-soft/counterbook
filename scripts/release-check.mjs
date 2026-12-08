// SPDX-License-Identifier: MIT
/*
 * The release workflow's first step: the pushed tag must equal the version of the published
 * package. Prints the npm dist-tag to publish under (`alpha` for
 * 0.1.0-alpha.3, `latest` for a release), and writes it to $GITHUB_OUTPUT when set.
 *
 *   node scripts/release-check.mjs v0.1.0-alpha.0
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tag = process.argv[2] ?? '';
const match = /^v(\d+\.\d+\.\d+(?:-([0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*)?)$/.exec(tag);
if (!match) {
  console.error(`"${tag}" is not a release tag like v0.1.0 or v0.1.0-alpha.0`);
  process.exit(1);
}
const [, version, preid] = match;

const wrong = [];
let count = 0;
for (const dir of readdirSync(join(root, 'packages'))) {
  const file = join(root, 'packages', dir, 'package.json');
  if (!existsSync(file)) continue;
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (manifest.private) continue;
  count++;
  if (manifest.version !== version) wrong.push(`${manifest.name}@${manifest.version}`);
}
if (wrong.length) {
  console.error(
    `Tag ${tag} does not match these packages: ${wrong.join(', ')}. ` +
      'Run `pnpm version-packages`, commit, and tag that commit.',
  );
  process.exit(1);
}

const distTag = preid ?? 'latest';
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `dist-tag=${distTag}\n`);
console.log(`Release ${version} of ${String(count)} packages under the dist-tag "${distTag}".`);
