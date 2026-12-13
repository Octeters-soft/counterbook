// SPDX-License-Identifier: MIT
/*
 * Builds the one package that goes to npm, `counterbook`, in packages/counterbook/pkg.
 *
 * The workspace keeps one private package per part (@counterbook/core, @counterbook/ledger …).
 * The published package carries them all: each part's `dist` and `migrations` sit under
 * `parts/<name>/`, and every import of `@counterbook/<name>[/<path>]` in the built files is
 * rewritten to a relative path, through that part's own `exports` map. A part finds its
 * migrations next to its `dist` (`new URL('../migrations/', import.meta.url)`), so that layout
 * is kept. The manifest lists the parts' third-party dependencies instead of the parts.
 *
 * Run `pnpm build` first.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const umbrellaDir = join(root, 'packages', 'counterbook');
const out = join(umbrellaDir, 'pkg');
const SCOPE = '@counterbook/';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const umbrella = read(join(umbrellaDir, 'package.json'));

/** Every workspace part the umbrella depends on, by package name. */
const parts = new Map();
for (const dir of readdirSync(join(root, 'packages'))) {
  const file = join(root, 'packages', dir, 'package.json');
  if (!existsSync(file)) continue;
  const manifest = read(file);
  if (manifest.name?.startsWith(SCOPE)) parts.set(manifest.name, { dir: dir, manifest });
}
const included = Object.keys(umbrella.dependencies ?? {}).filter((n) => n.startsWith(SCOPE));
for (const name of included) {
  if (!parts.has(name)) throw new Error(`${name} is not a workspace package`);
  if (!existsSync(join(root, 'packages', parts.get(name).dir, 'dist'))) {
    throw new Error(`${name} has no dist folder. Run \`pnpm build\` first.`);
  }
}
// A part may only import parts that are bundled too.
for (const name of included) {
  for (const dep of Object.keys(parts.get(name).manifest.dependencies ?? {})) {
    if (dep.startsWith(SCOPE) && !included.includes(dep)) {
      throw new Error(`${name} depends on ${dep}, which counterbook does not bundle`);
    }
  }
}

/** The file an `exports` entry resolves to for `import`. */
function importTarget(entry) {
  if (typeof entry === 'string') return entry;
  return entry?.import ?? entry?.default;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1. Copy the built files, without source maps: the sources they point at are not shipped.
const skip = (src) => !/\.(js|d\.ts)\.map$/.test(src);
cpSync(join(umbrellaDir, 'dist'), join(out, 'dist'), { recursive: true, filter: skip });
rmSync(join(out, 'dist', 'cli.js'), { force: true });
rmSync(join(out, 'dist', 'cli.d.ts'), { force: true });
for (const name of included) {
  const { dir } = parts.get(name);
  const short = name.slice(SCOPE.length);
  for (const folder of ['dist', 'migrations']) {
    const from = join(root, 'packages', dir, folder);
    if (existsSync(from)) {
      cpSync(from, join(out, 'parts', short, folder), { recursive: true, filter: skip });
    }
  }
}

// 2. Rewrite every `@counterbook/…` specifier to a relative path.
function files(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}
const specifier = /(['"])@counterbook\/([a-z-]+)((?:\/[a-z-]+)*)\1/g;
let rewritten = 0;
for (const file of files(out)) {
  if (!/\.(js|d\.ts)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  const next = text
    .replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n')
    .replace(specifier, (_, quote, part, sub) => {
      const name = SCOPE + part;
      if (!included.includes(name)) throw new Error(`${file}: imports ${name}, not bundled`);
      const target = importTarget(parts.get(name).manifest.exports?.[`.${sub}`]);
      if (!target) throw new Error(`${file}: ${name} does not export ".${sub}"`);
      let rel = relative(dirname(file), join(out, 'parts', part, target))
        .split(sep)
        .join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      rewritten++;
      return `${quote}${rel}${quote}`;
    })
    // What is left is prose (TSDoc, messages): name the public import path instead.
    .replace(/@counterbook\/([a-z-]+)((?:\/[a-z-]+)*)/g, (_, part, sub) =>
      part === 'core' ? `counterbook${sub}` : `counterbook/${part}${sub}`,
    );
  if (next.includes(SCOPE)) throw new Error(`${file}: an ${SCOPE} reference is left`);
  if (next !== text) writeFileSync(file, next);
}

// 3. The manifest: the parts' third-party dependencies, all at one version each.
const dependencies = {};
const peerDependencies = { ...umbrella.peerDependencies };
const peerDependenciesMeta = { ...umbrella.peerDependenciesMeta };
// Peers a runtime part needs, such as the host's own drizzle-orm: required whatever test-utils says.
const requiredPeers = new Set();
function add(into, dep, range, from) {
  if (dep.startsWith(SCOPE)) return;
  if (into[dep] && into[dep] !== range) {
    throw new Error(`${dep}: ${from} wants ${range}, another part wants ${into[dep]}`);
  }
  into[dep] = range;
}
for (const name of included) {
  const { manifest } = parts.get(name);
  // Test helpers pull in Testcontainers; only projects that import `counterbook/test-utils`
  // need it, so its dependencies are optional peers.
  const testOnly = name === `${SCOPE}test-utils`;
  for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
    if (dep.startsWith(SCOPE)) continue;
    if (testOnly && !dependencies[dep]) {
      add(peerDependencies, dep, range, name);
      peerDependenciesMeta[dep] = { optional: true };
    } else add(dependencies, dep, range, name);
  }
  for (const [dep, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (dep.startsWith(SCOPE)) continue;
    add(peerDependencies, dep, range, name);
    if (testOnly || manifest.peerDependenciesMeta?.[dep]?.optional) {
      peerDependenciesMeta[dep] = { optional: true };
    } else requiredPeers.add(dep);
  }
}

// A peer a runtime part requires stays required, and is never also a dependency (test-utils lists
// drizzle-orm as one).
const withoutRequiredPeers = (o) =>
  Object.fromEntries(Object.entries(o).filter(([dep]) => !requiredPeers.has(dep)));

const withoutDependencies = (o) =>
  Object.fromEntries(
    Object.entries(o).filter(([dep]) => !(dep in dependencies) || requiredPeers.has(dep)),
  );
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const exportsMap = Object.fromEntries(
  Object.entries(umbrella.exports).filter(([key]) => key !== './cli'),
);
const manifest = {
  name: umbrella.name,
  version: umbrella.version,
  description: umbrella.description,
  keywords: umbrella.keywords,
  license: umbrella.license,
  homepage: umbrella.homepage,
  bugs: umbrella.bugs,
  repository: { type: 'git', url: umbrella.repository.url },
  type: 'module',
  sideEffects: false,
  exports: exportsMap,
  bin: { counterbook: './parts/core/dist/cli.js' },
  files: ['dist', 'parts', 'README.md', 'CHANGELOG.md', 'LICENSE'],
  engines: umbrella.engines,
  dependencies: sorted(withoutRequiredPeers(dependencies)),
  // A test-utils dependency that a runtime part also needs is a plain dependency, not a peer.
  peerDependencies: sorted(withoutDependencies(peerDependencies)),
  peerDependenciesMeta: sorted(withoutRequiredPeers(withoutDependencies(peerDependenciesMeta))),
  publishConfig: umbrella.publishConfig,
};
writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(join(umbrellaDir, 'README.md'), join(out, 'README.md'));
cpSync(join(umbrellaDir, 'LICENSE'), join(out, 'LICENSE'));
if (existsSync(join(umbrellaDir, 'CHANGELOG.md'))) {
  cpSync(join(umbrellaDir, 'CHANGELOG.md'), join(out, 'CHANGELOG.md'));
}

console.log(
  `Bundled ${manifest.name}@${manifest.version} with ${String(included.length)} parts ` +
    `(${String(rewritten)} imports rewritten) into ${relative(root, out)}.`,
);
