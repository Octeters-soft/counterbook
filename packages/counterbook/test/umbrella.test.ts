// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The umbrella mirrors every subpath of every part, and re-exports the parts' own values, never
// copies.
const require = createRequire(import.meta.url);
const RUNTIME = [
  'core',
  'client',
  'platform',
  'ledger',
  'party',
  'item',
  'accounting',
  'inventory',
  'budget',
  'procurement',
  'test-utils',
] as const;

interface Manifest {
  readonly exports: Record<string, unknown>;
  readonly dependencies: Record<string, string>;
  readonly bin?: Record<string, string>;
}

function manifest(specifier: string): Manifest {
  return JSON.parse(readFileSync(require.resolve(specifier), 'utf8')) as Manifest;
}

const umbrella = manifest('../package.json');

/** Each umbrella subpath and the package specifier it stands for. */
const expected = RUNTIME.flatMap((name) =>
  Object.keys(manifest(`@counterbook/${name}/package.json`).exports)
    .filter((key) => key !== './package.json')
    .map((key) => {
      const sub = key === '.' ? '' : key.slice(2);
      const from = `@counterbook/${name}${sub ? `/${sub}` : ''}`;
      const at = name === 'core' ? key : `./${name}${sub ? `/${sub}` : ''}`;
      return { at, from };
    }),
);

describe('counterbook', () => {
  it('has exactly one subpath for every subpath of every part', () => {
    const own = Object.keys(umbrella.exports).filter((key) => key !== './package.json');
    expect(own.sort()).toEqual(expected.map((e) => e.at).sort());
  });

  it('depends on every part at the same version', () => {
    expect(umbrella.dependencies).toEqual(
      Object.fromEntries(RUNTIME.map((name) => [`@counterbook/${name}`, 'workspace:*'])),
    );
  });

  it.each(expected)('re-exports $from unchanged at $at', async ({ at, from }) => {
    const self = at === '.' ? 'counterbook' : `counterbook/${at.slice(2)}`;
    const mine = (await import(self)) as Record<string, unknown>;
    const theirs = (await import(from)) as Record<string, unknown>;
    expect(Object.keys(mine).sort()).toEqual(Object.keys(theirs).sort());
    for (const key of Object.keys(theirs)) expect(mine[key], key).toBe(theirs[key]);
  });

  it('ships the counterbook CLI', () => {
    expect(umbrella.bin).toEqual({ counterbook: './dist/cli.js' });
  });
});
