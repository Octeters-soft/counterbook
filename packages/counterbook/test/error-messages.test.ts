// SPDX-License-Identifier: MIT
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Every error this repository defines carries an English message, so no error body falls back
// to a message made from its code.
const root = fileURLToPath(new URL('../../..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

/** The text of each `defineError…(…)` call: from the name to its closing parenthesis. */
function calls(text: string): { line: number; body: string }[] {
  const found: { line: number; body: string }[] = [];
  const pattern = /defineError\s*[<(]/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    if (/function\s+$/.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
    let i = m.index + m[0].length - 1;
    // Skip the type arguments, then match the call's parentheses.
    if (text[i] === '<') {
      for (let angles = 0; i < text.length; i++) {
        if (text[i] === '<') angles++;
        if (text[i] === '>' && text[i - 1] !== '=') angles--;
        if (angles === 0) break;
      }
      i = text.indexOf('(', i);
    }
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      if (text[i] === ')' && --depth === 0) break;
    }
    found.push({
      line: text.slice(0, m.index).split('\n').length,
      body: text.slice(m.index, i + 1),
    });
  }
  return found;
}

describe('error messages', () => {
  it('gives every defined error an explicit message', () => {
    const dirs = ['packages', 'examples'].flatMap((top) =>
      readdirSync(join(root, top))
        .map((name) => join(root, top, name, 'src'))
        .filter((dir) => {
          try {
            return statSync(dir).isDirectory();
          } catch {
            return false;
          }
        }),
    );
    const missing: string[] = [];
    let seen = 0;
    for (const file of dirs.flatMap(sources)) {
      for (const call of calls(readFileSync(file, 'utf8'))) {
        seen++;
        if (!/\bmessage\s*:/.test(call.body)) missing.push(`${relative(root, file)}:${call.line}`);
      }
    }
    expect(seen).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });
});
