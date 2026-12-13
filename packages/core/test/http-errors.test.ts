// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  contribute,
  definePlugin,
  defineService,
  errorSummary,
  loggerPoint,
} from '@counterbook/core';
import type { Logger } from '@counterbook/core';
import { allowAllAuthorizer, createTestCore, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';

const MARKER = 'leak.marker@example.com';
const logged: unknown[] = [];
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (message, data) => logged.push({ message, data }),
  error: (message, data) => logged.push({ message, data }),
  child: () => logger,
};

const plugins = [
  definePlugin({
    id: 'probe',
    version: '0.0.0',
    services: {
      overflow: defineService({
        input: z.object({ value: z.string() }),
        output: z.object({ ok: z.boolean() }),
        permission: 'probe.run',
        kind: 'mutation',
        async handler(input, ctx) {
          await ctx.tx.execute(sql`SELECT ${input.value}::bigint`);
          return { ok: true };
        },
      }),
      crash: defineService({
        input: z.object({ value: z.string() }),
        output: z.object({ ok: z.boolean() }),
        permission: 'probe.run',
        kind: 'mutation',
        async handler(input, ctx) {
          await ctx.tx.execute(sql`SELECT ${input.value}::int`);
          return { ok: true };
        },
      }),
      ok: defineService({
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        permission: 'probe.run',
        kind: 'query',
        handler: () => Promise.resolve({ ok: true }),
      }),
    },
    endpoints: [
      { method: 'POST', path: '/probe/overflow', service: 'overflow' },
      { method: 'POST', path: '/probe/crash', service: 'crash' },
      { method: 'GET', path: '/probe/thing', service: 'ok' },
      { method: 'POST', path: '/probe/thing', service: 'ok' },
    ],
  }),
  definePlugin({
    id: 'probe-logger',
    version: '0.0.0',
    contributes: [contribute(loggerPoint, logger)],
  }),
  allowAllAuthorizer(),
] as const;

let t: TestCore<typeof plugins>;
const organizationId = testOrganizationId();

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: {
      resolveCallContext: () =>
        Promise.resolve({ actor: { type: 'user', userId: 'u' }, organizationId }),
    },
  });
});
afterAll(async () => {
  await t.close();
});

async function send(method: string, path: string, body?: unknown) {
  const res = await t.core.handler(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, allow: res.headers.get('allow'), body: (await res.json()) as never };
}

describe('HTTP error handling', () => {
  it('answers an out-of-range value with 422, not 500', async () => {
    const r = await send('POST', '/probe/overflow', { value: '9'.repeat(29) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'VALUE_OUT_OF_RANGE', params: { reason: 'numeric' } });
    expect(JSON.stringify(r.body)).not.toContain('9'.repeat(29));
  });

  it('logs an unexpected database error without its parameters', async () => {
    logged.length = 0;
    const r = await send('POST', '/probe/crash', { value: MARKER });
    expect(r.status).toBe(500);
    const text = JSON.stringify(logged);
    expect(text).toContain('22P02');
    expect(text).toContain('SELECT');
    expect(text).not.toContain(MARKER);
  });

  it('summarizes a failed query for storage without its parameters', async () => {
    const err = await t.db.execute(sql`SELECT ${MARKER}::int`).catch((e: unknown) => e);
    const summary = errorSummary(err);
    expect(summary).toContain('22P02');
    expect(summary).not.toContain(MARKER);
  });

  it('answers a wrong method with 405 and Allow, and an unknown path with 404', async () => {
    const put = await send('PUT', '/probe/overflow', {});
    expect(put.status).toBe(405);
    expect(put.allow).toBe('POST');
    expect(put.body).toMatchObject({ code: 'METHOD_NOT_ALLOWED' });
    const del = await send('DELETE', '/probe/thing');
    expect(del.status).toBe(405);
    expect(del.allow).toBe('GET, POST');
    expect((await send('POST', '/probe/nothing', {})).status).toBe(404);
  });
});
