// SPDX-License-Identifier: MIT
/*
 * The pack check: packs the bundled `counterbook` package (scripts/bundle.mjs) as npm would,
 * checks the tarball, installs it into a new project outside the workspace, then imports and
 * type-checks every export path and runs the CLI. Run `pnpm build && pnpm bundle` first.
 * `--keep` leaves the project behind.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const problems = [];

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Every file path an `exports` entry points at (conditions flattened). */
function targets(entry) {
  if (typeof entry === 'string') return [entry];
  if (entry && typeof entry === 'object') return Object.values(entry).flatMap(targets);
  return [];
}

const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// scripts/bundle.mjs writes the one published package here.
const bundle = join(root, 'packages', 'counterbook', 'pkg');
if (!existsSync(join(bundle, 'package.json'))) {
  console.error('No bundle. Run `pnpm build && pnpm bundle` first.');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(bundle, 'package.json'), 'utf8'));

const work = mkdtempSync(join(tmpdir(), 'counterbook-pack-'));
const tarballs = join(work, 'tarballs');
mkdirSync(tarballs);

// 1. Pack, and check the tarball.
run('npm', ['pack', '--pack-destination', tarballs], bundle);
const file = readdirSync(tarballs)[0];
if (!file) {
  console.error('npm pack wrote no tarball');
  process.exit(1);
}
const tarball = join(tarballs, file);
const entries = new Set(run('tar', ['-tzf', tarball], root).split('\n').filter(Boolean));
const packedManifest = run('tar', ['-xzf', tarball, '-O', 'package/package.json'], root);
if (packedManifest.includes('workspace:') || packedManifest.includes('@counterbook/')) {
  problems.push('the packed package.json still names a workspace package');
}
const has = (prefix) =>
  [...entries].some((e) => e === `package/${prefix}` || e.startsWith(`package/${prefix}/`));
for (const r of ['dist', 'parts', 'README.md', 'LICENSE']) {
  if (!has(r)) problems.push(`tarball lacks ${r}`);
}
for (const part of readdirSync(join(bundle, 'parts'))) {
  const src = join(root, 'packages', part, 'migrations');
  if (existsSync(src) && !has(`parts/${part}/migrations`)) {
    problems.push(`tarball lacks the ${part} migrations`);
  }
}
if ([...entries].some((e) => e.endsWith('.map'))) problems.push('tarball contains source maps');
// The host's drizzle-orm is the only copy: a required peer, never bundled as a dependency.
const packed = JSON.parse(packedManifest);
if (
  !packed.peerDependencies?.['drizzle-orm'] ||
  packed.peerDependenciesMeta?.['drizzle-orm']?.optional
) {
  problems.push('drizzle-orm must be a required peer dependency');
}
for (const dep of ['drizzle-orm', 'pg']) {
  if (packed.dependencies?.[dep]) problems.push(`${dep} must not be a dependency`);
}
for (const [key, entry] of Object.entries(manifest.exports ?? {})) {
  for (const target of targets(entry)) {
    if (!entries.has(`package/${target.replace(/^\.\//, '')}`)) {
      problems.push(`export "${key}" points at ${target}, missing from the tarball`);
    }
  }
}
for (const target of Object.values(manifest.bin ?? {})) {
  if (!entries.has(`package/${target.replace(/^\.\//, '')}`)) {
    problems.push(`bin ${target} is missing from the tarball`);
  }
}

// 2. Install the tarball into a project outside the workspace, with every optional peer, so
// that `counterbook/test-utils` loads too.
const consumer = join(work, 'consumer');
mkdirSync(consumer);
const dev = rootManifest.devDependencies;
writeFileSync(
  join(consumer, 'package.json'),
  JSON.stringify(
    {
      name: 'counterbook-pack-check',
      private: true,
      type: 'module',
      // The repository's own pnpm, not whichever is installed globally.
      packageManager: rootManifest.packageManager,
      dependencies: { [manifest.name]: `file:${tarball}` },
      devDependencies: {
        ...manifest.peerDependencies,
        '@types/node': dev['@types/node'],
        vitest: dev.vitest,
      },
    },
    null,
    2,
  ),
);

const specs = Object.keys(manifest.exports ?? { '.': '' })
  .filter((key) => key !== './package.json')
  .map((key) => (key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`));

if (!problems.length) {
  try {
    run('pnpm', ['install', '--reporter=silent'], consumer);
  } catch (err) {
    problems.push(`installing the tarballs failed:\n${err.stderr || err.message}`);
  }
}

// 3. Import every export path at run time, and type-check a file that imports them all.
if (!problems.length) {
  writeFileSync(
    join(consumer, 'imports.mjs'),
    [
      'const failed = [];',
      `for (const spec of ${JSON.stringify(specs)}) {`,
      '  try { await import(spec); } catch (err) { failed.push(`${spec}: ${err.message}`); }',
      '}',
      'if (failed.length) { console.error(failed.join("\\n")); process.exit(1); }',
    ].join('\n'),
  );
  try {
    run('node', ['imports.mjs'], consumer);
  } catch (err) {
    problems.push(`importing at run time failed:\n${err.stderr || err.message}`);
  }

  // Every binary the package declares runs from the consumer's node_modules/.bin.
  for (const bin of Object.keys(manifest.bin ?? {})) {
    try {
      const out = run(join(consumer, 'node_modules', '.bin', bin), ['--help'], consumer);
      if (!out.includes('Usage')) problems.push(`${bin} --help printed no usage`);
    } catch (err) {
      problems.push(`${bin} --help failed:\n${err.stderr || err.message}`);
    }
  }

  writeFileSync(
    join(consumer, 'check.ts'),
    specs
      .map((spec, i) => `import * as m${String(i)} from '${spec}';\nvoid m${String(i)};`)
      .join('\n') + '\nexport {};\n',
  );
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'es2023',
        module: 'nodenext',
        moduleResolution: 'nodenext',
        types: ['node'],
        noEmit: true,
        // Declaration files are checked too, so a type our packages expose from an
        // undeclared dependency shows up. Third-party ones have errors of their own
        // (drizzle's optional drivers), so only ours and check.ts count.
        skipLibCheck: false,
      },
      files: ['check.ts'],
    }),
  );
  let output = '';
  try {
    run(join(root, 'node_modules', '.bin', 'tsc'), ['-p', consumer], consumer);
  } catch (err) {
    output = String(err.stdout ?? err.message);
  }
  const ours = output
    .split('\n')
    .filter(
      (line) =>
        /error TS/.test(line) &&
        (line.startsWith('check.ts') || /[/\\]counterbook[/\\]/.test(line)),
    );
  if (ours.length) problems.push(`type-checking the imports failed:\n    ${ours.join('\n    ')}`);
}

if (problems.length) {
  console.error(`Pack check failed (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  console.error(`The project is kept at ${work}`);
  process.exit(1);
}
if (!keep) rmSync(work, { recursive: true, force: true });
console.log(
  `Pack check passed (${manifest.name}@${manifest.version}, ${specs.length} export path(s))${keep ? `; kept at ${work}` : ''}.`,
);
