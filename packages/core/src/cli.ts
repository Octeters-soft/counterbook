#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Core } from './core.js';

const usage = `Usage:
  counterbook migrate [--status] --config <file>
  counterbook seed --config <file>

The config module exports the core as its default export (or as "core").`;

function isCore(x: unknown): x is Core {
  return typeof x === 'object' && x !== null && typeof (x as Core).migrate === 'function';
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      status: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command || !values.config) {
    console.log(usage);
    return values.help ? 0 : 1;
  }
  const mod = (await import(pathToFileURL(resolve(values.config)).href)) as {
    default?: unknown;
    core?: unknown;
  };
  const core = isCore(mod.default) ? mod.default : isCore(mod.core) ? mod.core : undefined;
  if (!core) {
    console.error(`${values.config} does not export a core (default export or "core").`);
    return 1;
  }

  if (command === 'migrate' && values.status) {
    const s = await core.migrationStatus();
    for (const m of s.applied) console.log(`applied  ${m.plugin}/${m.tag}`);
    for (const m of s.pending) console.log(`pending  ${m.plugin}/${m.tag}`);
    for (const m of s.changed) console.log(`CHANGED  ${m.plugin}/${m.tag}`);
    return s.changed.length ? 1 : 0;
  }
  if (command === 'migrate') {
    const r = await core.migrate();
    console.log(
      r.applied.length ? `Applied ${r.applied.length} migration(s).` : 'Nothing to migrate.',
    );
    return 0;
  }
  if (command === 'seed') {
    await core.seed();
    console.log('Seeds done.');
    return 0;
  }
  console.log(usage);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
