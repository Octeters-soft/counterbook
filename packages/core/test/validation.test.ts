// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CoreConfigInvalid,
  createCore,
  defineEvent,
  definePlugin,
  defineService,
  drizzleAdapter,
} from '@counterbook/core';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { buildRegistry } from '../src/registry.js';
import { allowAllAuthorizer } from '@counterbook/test-utils';
import { notesPlugin, tagsPlugin } from './fixtures/plugins.js';

function problems(plugins: Parameters<typeof buildRegistry>[0]): string[] {
  try {
    buildRegistry(plugins);
    return [];
  } catch (err) {
    if (CoreConfigInvalid.is(err)) return err.params.problems;
    throw err;
  }
}

const svc = defineService({
  input: z.object({}),
  output: z.null(),
  permission: 'a.x',
  kind: 'query',
  handler: () => Promise.resolve(null),
});

describe('startup validation', () => {
  it('accepts a valid set and orders plugins by dependencies, ties by id', () => {
    const r = buildRegistry([tagsPlugin(), allowAllAuthorizer(), notesPlugin()]);
    expect(r.plugins.map((p) => p.id)).toEqual(['notes', 'tags', 'test-authorizer']);
  });

  it('fails without an Authorizer (secure by default)', () => {
    expect(problems([notesPlugin()]).join('\n')).toMatch(/No Authorizer/);
  });

  it('lists every problem at once', () => {
    const found = problems([
      notesPlugin(),
      notesPlugin(),
      definePlugin({ id: 'Bad_Id', version: 'x' }),
      definePlugin({
        id: 'needs',
        version: '1.0.0',
        dependsOn: { missing: '^1.0.0', notes: '^2.0.0' },
      }),
      definePlugin({
        id: 'hooks',
        version: '1.0.0',
        hooks: [
          { target: 'notes.*', when: 'before', handler: () => Promise.resolve(undefined) },
          { target: 'notes.nope', when: 'after', handler: () => Promise.resolve() },
        ],
      }),
      definePlugin({
        id: 'naming',
        version: '1.0.0',
        services: { x: svc },
        permissions: [{ id: 'other.perm' }],
        events: {
          e: defineEvent({ type: 'other.thing.happened', version: 1, schema: z.object({}) }),
        },
      }),
    ]);
    const text = found.join('\n');
    expect(text).toMatch(/Duplicate plugin id "notes"/);
    expect(text).toMatch(/Plugin id "Bad_Id" must match/);
    expect(text).toMatch(/invalid version "x"/);
    expect(text).toMatch(/depends on "missing", which is not installed/);
    expect(text).toMatch(/needs "notes" \^2.0.0, but version 0.1.0 is installed/);
    expect(text).toMatch(/Before hook of "hooks" uses a wildcard/);
    expect(text).toMatch(/After hook of "hooks" targets unknown service "notes.nope"/);
    expect(text).toMatch(/Service "naming.x" has permission "a.x" not prefixed/);
    expect(text).toMatch(/Permission "other.perm"/);
    expect(text).toMatch(/Event type "other.thing.happened"/);
    expect(text).toMatch(/No Authorizer/);
  });

  it('detects dependency cycles', () => {
    const found = problems([
      allowAllAuthorizer(),
      definePlugin({ id: 'a', version: '1.0.0', dependsOn: { b: '*' } }),
      definePlugin({ id: 'b', version: '1.0.0', dependsOn: { a: '*' } }),
    ]);
    expect(found).toContain('Plugin dependencies contain a cycle');
  });

  it('checks extension field targets', () => {
    const found = problems([
      allowAllAuthorizer(),
      definePlugin({
        id: 'x',
        version: '1.0.0',
        extensionFields: [{ entity: 'party.party', key: 'k', schema: z.string() }],
      }),
    ]);
    expect(found.join()).toMatch(/targets unknown entity "party.party"/);
  });
});

describe('core.services()', () => {
  it('lists every service with its permission, kind, schema and endpoints, sorted', async () => {
    // Listing services needs no database connection.
    const pool = new pg.Pool({ connectionString: 'postgres://unused@localhost:1/none' });
    const core = createCore({
      database: drizzleAdapter(drizzle({ client: pool })),
      plugins: [
        notesPlugin(),
        allowAllAuthorizer(),
        definePlugin({
          id: 'global-test',
          version: '1.0.0',
          services: { look: { ...svc, permission: 'global-test.look', scope: 'global' } },
          endpoints: [{ method: 'POST', path: '/global-test/look', service: 'look' }],
        }),
      ],
      logLevel: 'error',
    });
    const listed = core.services();
    const names = listed.map((s) => s.name);
    expect(names).toEqual([...names].sort());
    expect(names).toContain('global-test.look');
    const look = listed.find((s) => s.name === 'global-test.look');
    expect(look).toMatchObject({
      pluginId: 'global-test',
      key: 'look',
      permission: 'global-test.look',
      kind: 'query',
      scope: 'global',
      endpoints: [{ method: 'POST', path: '/global-test/look' }],
    });
    expect(look?.input.safeParse({}).success).toBe(true);
    expect(listed.filter((s) => s.scope === 'global').map((s) => s.name)).toContain(
      'global-test.look',
    );
    await pool.end();
  });
});
