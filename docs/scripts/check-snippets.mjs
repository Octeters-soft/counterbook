// SPDX-License-Identifier: MIT
/*
 * The guide-code check: every fenced `ts` block in the README, the guides and
 * the package READMEs is written out as its own module and type-checked against the workspace
 * packages, as a consumer would import them. A block fenced as `ts no-check` is an intentional
 * fragment and is skipped. `snippets/prelude.ts` declares, with real types, what the guides take
 * as given: `core` with every v0.1 plugin, `api`, `ctx`, `identity`, `db`, `pool`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const docs = fileURLToPath(new URL('..', import.meta.url));
const root = join(docs, '..');
const out = join(docs, '.snippets');

const sources = [
  join(root, 'README.md'),
  ...readdirSync(join(docs, 'guides'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => join(docs, 'guides', f)),
  ...readdirSync(join(root, 'packages')).map((p) => join(root, 'packages', p, 'README.md')),
].filter((f) => {
  try {
    readFileSync(f);
    return true;
  } catch {
    return false;
  }
});

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

let checked = 0;
let skipped = 0;
const origin = new Map();
for (const file of sources) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const rel = relative(root, file);
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(ts|typescript)\b(.*)$/.exec(lines[i]);
    if (!open) continue;
    const start = i + 1;
    let end = start;
    while (end < lines.length && !lines[end].startsWith('```')) end++;
    i = end;
    if (/\bno-check\b/.test(open[2])) {
      skipped++;
      continue;
    }
    const name = `${rel.replace(/[^A-Za-z0-9]+/g, '_')}_L${String(start)}.ts`;
    origin.set(name, { rel, line: start });
    // Each block is a module of its own, so blocks never see each other's names.
    writeFileSync(
      join(out, name),
      `// ${rel}:${String(start)}\n${lines.slice(start, end).join('\n')}\nexport {};\n`,
    );
    checked++;
  }
}

const tsconfig = join(out, 'tsconfig.json');
writeFileSync(
  tsconfig,
  JSON.stringify(
    {
      extends: '../../tsconfig.base.json',
      compilerOptions: { noEmit: true, types: ['node'], noUnusedLocals: false },
      include: ['./*.ts', '../snippets/prelude.ts'],
    },
    null,
    2,
  ),
);

try {
  execFileSync('pnpm', ['exec', 'tsc', '-p', tsconfig], {
    cwd: docs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (error) {
  const output = /** @type {{ stdout?: string }} */ (error).stdout ?? String(error);
  // Point each error at the Markdown file and line it came from.
  const mapped = output.replace(
    /(?:\.snippets\/)?([A-Za-z0-9_]+_L(\d+)\.ts)\((\d+),(\d+)\)/g,
    (match, name, _start, line) => {
      const o = origin.get(name);
      return o ? `${o.rel}:${String(o.line + Number(line) - 2)}` : match;
    },
  );
  console.error(mapped.trim());
  console.error(`\nGuide code check failed (${String(checked)} block(s) checked).`);
  process.exit(1);
}
console.log(
  `Guide code check passed (${String(checked)} block(s) checked, ${String(skipped)} marked no-check, ` +
    `${String(sources.length)} file(s)).`,
);
