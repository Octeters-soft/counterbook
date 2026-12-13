// SPDX-License-Identifier: MIT
import { cp, mkdtemp, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, definePlugin, drizzleAdapter, MigrationError, query } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import {
  allowAllAuthorizer,
  createTestCore,
  createTestDatabase,
  testDatabaseUrl,
  testOrganizationId,
} from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { notesMigrations, notesPlugin, tagsPlugin } from './fixtures/plugins.js';

async function emptyDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  return createTestDatabase({
    adminUrl: testDatabaseUrl(),
    templateName: 'oc_tpl_empty',
    prepare: () => Promise.resolve(),
  });
}

describe('migrations', () => {
  it('applies runtime and plugin migrations once, in order, and reports status', async () => {
    const database = await emptyDatabase();
    const pool = new pg.Pool({ connectionString: database.url });
    try {
      const core = createCore({
        plugins: [notesPlugin(), tagsPlugin(), allowAllAuthorizer()],
        database: drizzleAdapter(drizzle({ client: pool })),
        logLevel: 'silent',
      });
      expect((await core.migrationStatus()).pending).toEqual([
        { plugin: 'core', tag: '0000_init' },
        { plugin: 'core', tag: '0001_append_only' },
        { plugin: 'notes', tag: '0000_init' },
      ]);
      const [a, b] = await Promise.all([core.migrate(), core.migrate()]);
      expect([...a.applied, ...b.applied]).toEqual([
        { plugin: 'core', tag: '0000_init' },
        { plugin: 'core', tag: '0001_append_only' },
        { plugin: 'notes', tag: '0000_init' },
      ]);
      expect((await core.migrate()).applied).toEqual([]);
      const status = await core.migrationStatus();
      expect(status.pending).toEqual([]);
      expect(status.applied).toHaveLength(3);
    } finally {
      await pool.end();
      await database.drop();
    }
  });

  it('refuses to run when an applied migration file has changed', async () => {
    const database = await emptyDatabase();
    const pool = new pg.Pool({ connectionString: database.url });
    const dir = await mkdtemp(join(tmpdir(), 'oc-migrations-'));
    await cp(new URL(notesMigrations), dir, { recursive: true });
    const folder = pathToFileURL(`${dir}/`);
    const plugin = definePlugin({ ...notesPlugin(), migrations: { folder } });
    try {
      const core = createCore({
        plugins: [plugin, allowAllAuthorizer()],
        database: drizzleAdapter(drizzle({ client: pool })),
        logLevel: 'silent',
      });
      await core.migrate();
      await appendFile(join(dir, '0000_init.sql'), '\n-- edited\n');
      await expect(core.migrate()).rejects.toThrow(MigrationError);
      expect((await core.migrationStatus()).changed).toEqual([
        { plugin: 'notes', tag: '0000_init' },
      ]);
    } finally {
      await pool.end();
      await database.drop();
    }
  });

  it("checks that better-auth's tables exist first", async () => {
    const database = await emptyDatabase();
    const pool = new pg.Pool({ connectionString: database.url });
    try {
      const core = createCore({
        plugins: [notesPlugin(), allowAllAuthorizer()],
        database: drizzleAdapter(drizzle({ client: pool })),
        logLevel: 'silent',
        migrations: { requiredTables: ['user', 'organization'] },
      });
      await expect(core.migrate()).rejects.toThrow(/Run better-auth's migrations first/);
      await pool.query(
        'CREATE TABLE "user" (id text primary key); CREATE TABLE organization (id text primary key)',
      );
      await expect(core.migrate()).resolves.toBeDefined();
      const [row] = await query<{ n: number }>(
        core.db,
        sql`SELECT count(*)::int AS n FROM cb_core.migration`,
      );
      expect(row?.n).toBe(3);
    } finally {
      await pool.end();
      await database.drop();
    }
  });
});

describe('HTTP adapter', () => {
  const plugins = [notesPlugin(), tagsPlugin(), allowAllAuthorizer()] as const;
  let t: TestCore<typeof plugins>;
  const organizationId = testOrganizationId();

  beforeAll(async () => {
    t = await createTestCore({
      plugins,
      http: {
        basePath: '/api/core',
        resolveCallContext: (req): Promise<CallContext | null> =>
          Promise.resolve(
            req.headers.get('authorization') === 'Bearer test'
              ? { actor: { type: 'user', userId: 'http-user' }, organizationId }
              : null,
          ),
      },
    });
  });
  afterAll(async () => {
    await t.close();
  });

  function request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return t.core.handler(
      new Request(`http://localhost/api/core${path}`, {
        method,
        headers: { authorization: 'Bearer test', 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  it('maps endpoints to services, with bigint as strings', async () => {
    const created = await request('POST', '/notes', { title: 'web', amount: '1200' });
    expect(created.status).toBe(200);
    const note = (await created.json()) as { id: string; amount: string };
    expect(note.amount).toBe('1200');
    const fetched = await request('GET', `/notes/${note.id}`);
    expect(await fetched.json()).toMatchObject({ id: note.id, title: 'web', amount: '1200' });
  });

  it('returns typed errors with their status', async () => {
    const invalid = await request('POST', '/notes', { title: '' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      i18nKey: 'errors.VALIDATION_FAILED',
    });
    const again = (await (await request('POST', '/notes', { title: '' })).json()) as {
      message: string;
    };
    expect(again.message).toMatch(/^Invalid input at title/);

    const unauthenticated = await request('POST', '/notes', { title: 'x' }, { authorization: '' });
    expect(unauthenticated.status).toBe(401);

    const missing = await request('GET', '/nothing/here');
    expect(missing.status).toBe(404);

    const broken = await t.core.handler(
      new Request('http://localhost/api/core/notes', {
        method: 'POST',
        headers: { authorization: 'Bearer test' },
        body: '{not json',
      }),
    );
    expect(broken.status).toBe(400);
  });

  it('passes the Idempotency-Key header through', async () => {
    const first = await (
      await request('POST', '/notes', { title: 'idem' }, { 'idempotency-key': 'h-1' })
    ).json();
    const second = await (
      await request('POST', '/notes', { title: 'idem' }, { 'idempotency-key': 'h-1' })
    ).json();
    expect(second).toEqual(first);
    const reused = await request(
      'POST',
      '/notes',
      { title: 'other' },
      { 'idempotency-key': 'h-1' },
    );
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });
});
