// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export function canonical(value: unknown, acct: Record<string, string>): unknown {
  const names = new Map<string, string>();
  for (const [code, id] of Object.entries(acct)) names.set(id, `account:${code}`);
  const label = (id: string) => {
    let name = names.get(id);
    if (!name) {
      name = `id:${String(names.size - Object.keys(acct).length + 1)}`;
      names.set(id, name);
    }
    return name;
  };
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string') return key === 'seq' ? '<seq>' : v.replace(UUID, label);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return walk(value);
}

export function goldenDir(scenario: string): string {
  return join(dirname(fileURLToPath(import.meta.url)), scenario, 'expected');
}

export function golden(dir: string, name: string, actual: unknown): void {
  const file = join(dir, `${name}.json`);
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (process.env['UPDATE_GOLDEN'] === '1' || !existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
    return;
  }
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}
