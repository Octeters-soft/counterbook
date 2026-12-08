// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CoreConfigInvalid,
  defineNumberingSeries,
  definePlugin,
  defineService,
} from '@counterbook/core';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { eq } from 'drizzle-orm';
import { buildRegistry } from '../src/registry.js';
import { personalData } from '../src/schema.js';

const docsPlugin = () =>
  definePlugin({
    id: 'docs',
    version: '1.0.0',
    numberingSeries: [
      defineNumberingSeries({ id: 'docs.invoice', defaultFormat: 'INV-{YYYY}-{seq:4}' }),
      defineNumberingSeries({ id: 'docs.plain', defaultFormat: 'P{seq}' }),
      defineNumberingSeries({ id: 'docs.fiscal', defaultFormat: '{FY}/{MM}/{seq:3}' }),
    ],
    services: {
      next: defineService({
        input: z.object({
          series: z.string(),
          date: z.string().optional(),
          tokens: z.record(z.string(), z.string()).optional(),
          fail: z.boolean().optional(),
        }),
        output: z.string(),
        permission: 'docs.write',
        kind: 'mutation',
        async handler(input, ctx) {
          const n = await ctx.numbering.next(input.series, {
            ...(input.date ? { date: input.date } : {}),
            ...(input.tokens ? { tokens: input.tokens } : {}),
          });
          if (input.fail) throw new Error('rolled back');
          return n;
        },
      }),
      putPii: defineService({
        input: z.object({ subjectId: z.string(), value: z.unknown(), searchable: z.boolean() }),
        output: z.string(),
        permission: 'docs.write',
        kind: 'mutation',
        handler: (input, ctx) =>
          ctx.pii.put({
            subjectType: 'docs.person',
            subjectId: input.subjectId,
            field: 'docs.nationalId',
            value: input.value,
            searchable: input.searchable,
          }),
      }),
      replacePii: defineService({
        input: z.object({ ref: z.string(), value: z.unknown() }),
        output: z.null(),
        permission: 'docs.write',
        kind: 'mutation',
        async handler(input, ctx) {
          await ctx.pii.replace(input.ref, input.value);
          return null;
        },
      }),
      getPii: defineService({
        input: z.object({ refs: z.array(z.string()) }),
        output: z.array(z.tuple([z.string(), z.unknown()])),
        permission: 'docs.read',
        kind: 'query',
        async handler(input, ctx) {
          return [...(await ctx.pii.get(input.refs))];
        },
      }),
      findPii: defineService({
        input: z.object({ value: z.unknown() }),
        output: z.array(z.string()),
        permission: 'docs.read',
        kind: 'query',
        handler: async (input, ctx) => [
          ...(await ctx.pii.findBySearch('docs.nationalId', input.value)),
        ],
      }),
      can: defineService({
        input: z.object({ permission: z.string() }),
        output: z.boolean(),
        permission: 'docs.read',
        kind: 'query',
        handler: (input, ctx) => ctx.can(input.permission),
      }),
    },
  });

const plugins = [docsPlugin(), testAuthorizer((permission) => permission !== 'docs.secret')];
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

describe('numbering', () => {
  it('formats numbers and resets per year', async () => {
    const ctx = testCallContext();
    const next = (date: string) => t.core.api.docs.next({ series: 'docs.invoice', date }, ctx);
    expect(await next('2026-03-01')).toBe('INV-2026-0001');
    expect(await next('2026-12-31')).toBe('INV-2026-0002');
    expect(await next('2027-01-01')).toBe('INV-2027-0001');
    expect(await t.core.api.docs.next({ series: 'docs.plain' }, ctx)).toBe('P1');
  });

  it('keeps series apart per organization and uses caller tokens', async () => {
    const a = testCallContext();
    const b = testCallContext();
    const fiscal = (ctx: typeof a, fy: string) =>
      t.core.api.docs.next({ series: 'docs.fiscal', date: '2026-07-15', tokens: { FY: fy } }, ctx);
    expect(await fiscal(a, 'FY26')).toBe('FY26/07/001');
    expect(await fiscal(a, 'FY26')).toBe('FY26/07/002');
    expect(await fiscal(b, 'FY26')).toBe('FY26/07/001');
    expect(await fiscal(a, 'FY27')).toBe('FY27/07/001');
    await expect(
      t.core.api.docs.next({ series: 'docs.fiscal', date: '2026-07-15' }, a),
    ).rejects.toMatchObject({ code: 'NUMBERING_FORMAT_INVALID' });
  });

  it('is gap-free: a rolled-back call returns its number', async () => {
    const ctx = testCallContext();
    expect(await t.core.api.docs.next({ series: 'docs.plain' }, ctx)).toBe('P1');
    await expect(t.core.api.docs.next({ series: 'docs.plain', fail: true }, ctx)).rejects.toThrow(
      'rolled back',
    );
    expect(await t.core.api.docs.next({ series: 'docs.plain' }, ctx)).toBe('P2');
  });

  it('gives distinct, consecutive numbers to concurrent callers', async () => {
    const ctx = testCallContext();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => t.core.api.docs.next({ series: 'docs.plain' }, ctx)),
    );
    expect([...results].sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)))).toEqual(
      Array.from({ length: 25 }, (_, i) => `P${i + 1}`),
    );
  });

  it('rejects unknown series and bad formats at startup', async () => {
    await expect(
      t.core.api.docs.next({ series: 'docs.nope' }, testCallContext()),
    ).rejects.toMatchObject({ code: 'NUMBERING_SERIES_UNKNOWN' });
    let problems: string[] = [];
    try {
      buildRegistry([
        definePlugin({
          id: 'bad',
          version: '1.0.0',
          numberingSeries: [
            defineNumberingSeries({ id: 'other.x', defaultFormat: 'X{seq}' }),
            defineNumberingSeries({ id: 'bad.noseq', defaultFormat: 'X-{YYYY}' }),
            defineNumberingSeries({ id: 'bad.width', defaultFormat: '{YYYY:2}{seq}' }),
          ],
        }),
        ...plugins.slice(1),
      ]);
    } catch (err) {
      if (CoreConfigInvalid.is(err)) problems = err.params.problems;
    }
    expect(problems.join('\n')).toMatch(/"other.x" of plugin "bad" is not prefixed/);
    expect(problems.join('\n')).toMatch(/bad.noseq.*exactly once/);
    expect(problems.join('\n')).toMatch(/bad.width.*only \{seq\} takes a width/);
  });
});

describe('PII store', () => {
  it('stores values outside the caller tables, reads and replaces them by ref', async () => {
    const ctx = testCallContext();
    const ref = await t.core.api.docs.putPii(
      { subjectId: 's1', value: { number: 'AB-123' }, searchable: false },
      ctx,
    );
    expect(new Map(await t.core.api.docs.getPii({ refs: [ref] }, ctx)).get(ref)).toEqual({
      erased: false,
      value: { number: 'AB-123' },
    });
    await t.core.api.docs.replacePii({ ref, value: { number: 'CD-456' } }, ctx);
    expect(new Map(await t.core.api.docs.getPii({ refs: [ref] }, ctx)).get(ref)).toEqual({
      erased: false,
      value: { number: 'CD-456' },
    });
    const other = testCallContext();
    expect(await t.core.api.docs.getPii({ refs: [ref] }, other)).toEqual([]);
  });

  it('finds searchable values by exact match, case and space insensitive', async () => {
    const ctx = testCallContext();
    const ref = await t.core.api.docs.putPii(
      { subjectId: 's2', value: 'ZX-998', searchable: true },
      ctx,
    );
    await t.core.api.docs.putPii({ subjectId: 's3', value: 'ZX-998', searchable: false }, ctx);
    expect(await t.core.api.docs.findPii({ value: ' zx-998 ' }, ctx)).toEqual([ref]);
    expect(await t.core.api.docs.findPii({ value: 'ZX-998' }, testCallContext())).toEqual([]);
    await t.core.api.docs.replacePii({ ref, value: 'ZX-999' }, ctx);
    expect(await t.core.api.docs.findPii({ value: 'ZX-998' }, ctx)).toEqual([]);
    expect(await t.core.api.docs.findPii({ value: 'zx-999' }, ctx)).toEqual([ref]);
  });

  it('reports erased values as erased', async () => {
    const ctx = testCallContext();
    const ref = await t.core.api.docs.putPii(
      { subjectId: 's4', value: 'x', searchable: true },
      ctx,
    );
    await t.db
      .update(personalData)
      .set({ encryptedValue: null, lookupHash: null, erasedAt: new Date() })
      .where(eq(personalData.id, ref));
    expect(new Map(await t.core.api.docs.getPii({ refs: [ref] }, ctx)).get(ref)).toEqual({
      erased: true,
    });
  });
});

describe('ctx.can', () => {
  it('asks the authorizer about the entry actor', async () => {
    const ctx = testCallContext();
    expect(await t.core.api.docs.can({ permission: 'docs.write' }, ctx)).toBe(true);
    expect(await t.core.api.docs.can({ permission: 'docs.secret' }, ctx)).toBe(false);
  });
});
