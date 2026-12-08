// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CallDepthExceeded,
  definePlugin,
  Forbidden,
  IdempotencyKeyReused,
  Internal,
  OrganizationMismatch,
  OrganizationRequired,
  PluginNotDependency,
  query,
  ValidationFailed,
} from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import {
  createTestCore,
  testAuthorizer,
  testCallContext,
  testOrganizationId,
  testUser,
} from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { buildRegistry } from '../src/registry.js';
import { failures, notesPlugin, resetFixtures, tagsPlugin, trace } from './fixtures/plugins.js';

const denied = new Set<string>();
const plugins = [
  notesPlugin(),
  tagsPlugin(),
  testAuthorizer(
    (permission, actor) => !(actor.type === 'user' && denied.has(`${actor.userId}:${permission}`)),
  ),
] as const;

let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  resetFixtures();
  denied.clear();
});

async function outboxCount(organizationId: string): Promise<number> {
  const [row] = await query<{ n: number }>(
    t.db,
    sql`SELECT count(*)::int AS n FROM oc_core.event_log WHERE organization_id = ${organizationId}`,
  );
  return row?.n ?? 0;
}

describe('entry calls', () => {
  it('runs the pipeline in order and returns typed output', async () => {
    const ctx = testCallContext();
    const note = await t.core.api.notes.create({ title: '  hello ', amount: '250' }, ctx);
    expect(note.title).toBe('hello');
    expect(note.amount).toBe(250n);
    expect(trace).toEqual([
      'before:tags:entry',
      'handler:notes.create',
      'sync:hello',
      'after:tags:notes.create',
    ]);
    const found = await t.core.api.notes.get({ id: note.id }, ctx);
    expect(found?.amount).toBe(250n);
  });

  it('lets before hooks replace the input', async () => {
    const note = await t.core.api.notes.create({ title: 'shout' }, testCallContext());
    expect(note.title).toBe('SHOUT');
  });

  it('validates input', async () => {
    await expect(t.core.api.notes.create({ title: '' }, testCallContext())).rejects.toSatisfy(
      (e) => ValidationFailed.is(e) && e.params.issues[0]?.path[0] === 'title',
    );
  });

  it('requires an organization except for global services', async () => {
    const actor = testUser();
    await expect(t.core.api.notes.create({ title: 'x' }, { actor })).rejects.toSatisfy(
      OrganizationRequired.is,
    );
    await expect(t.core.api.notes.ping({}, { actor })).resolves.toBe('pong');
  });

  it('authorizes entry calls', async () => {
    const ctx = testCallContext();
    if (ctx.actor.type !== 'user') throw new Error('expected user');
    denied.add(`${ctx.actor.userId}:notes.note.create`);
    await expect(t.core.api.notes.create({ title: 'x' }, ctx)).rejects.toSatisfy(Forbidden.is);
  });

  it('rolls back everything, including the outbox, when the call fails', async () => {
    const ctx = testCallContext();
    await expect(t.core.api.notes.create({ title: 'doomed', fail: true }, ctx)).rejects.toThrow(
      'boom after insert',
    );
    expect(await t.core.api.notes.count({}, ctx)).toBe(0);
    expect(await outboxCount(ctx.organizationId as string)).toBe(0);
  });

  it('fails the call when emit is not awaited', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.api.notes.create({ title: 'lazy', skipAwait: true }, ctx),
    ).rejects.toSatisfy((e) => Internal.is(e) && /not awaited/.test(String(e.params.reason)));
    expect(await t.core.api.notes.count({}, ctx)).toBe(0);
  });

  it('retries the whole call on serialization failures and deadlocks', async () => {
    failures.create.push(Object.assign(new Error('deadlock'), { code: '40P01' }));
    failures.create.push(Object.assign(new Error('serialization'), { code: '40001' }));
    const ctx = testCallContext();
    await t.core.api.notes.create({ title: 'retry' }, ctx);
    expect(trace.filter((x) => x === 'handler:notes.create')).toHaveLength(3);
    expect(await t.core.api.notes.count({}, ctx)).toBe(1);
  });
});

describe('internal calls', () => {
  it('skip authorization but still run hooks', async () => {
    const ctx = testCallContext();
    if (ctx.actor.type !== 'user') throw new Error('expected user');
    denied.add(`${ctx.actor.userId}:notes.note.create`);
    const id = await t.core.api.tags.createViaNotes({ title: 'via tags' }, ctx);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(trace).toContain('before:tags:internal');
  });

  it('reject calls to plugins outside dependsOn', async () => {
    await expect(t.core.api.notes.callTags({}, testCallContext())).rejects.toSatisfy(
      PluginNotDependency.is,
    );
  });

  it('allow calls declared with calls or calledBy, without changing the init order', () => {
    const a = definePlugin({ id: 'call-a', version: '1.0.0', calls: ['call-b'] });
    const b = definePlugin({ id: 'call-b', version: '1.0.0', calledBy: ['call-c'] });
    const c = definePlugin({ id: 'call-c', version: '1.0.0' });
    const registry = buildRegistry([a, b, c, testAuthorizer(() => true)]);
    expect(registry.canCall('call-a', 'call-b')).toBe(true);
    expect(registry.canCall('call-b', 'call-a')).toBe(false);
    expect(registry.canCall('call-c', 'call-b')).toBe(true);
    expect(registry.canCall('call-c', 'call-a')).toBe(false);
    expect(registry.plugins.map((p) => p.id).filter((id) => id.startsWith('call-'))).toEqual([
      'call-a',
      'call-b',
      'call-c',
    ]);
  });

  it('limit nesting depth to 32', async () => {
    const ctx = testCallContext();
    await expect(t.core.api.notes.recurse({ times: 32 }, ctx)).resolves.toBe(32);
    await expect(t.core.api.notes.recurse({ times: 33 }, ctx)).rejects.toSatisfy(
      CallDepthExceeded.is,
    );
  });
});

describe('idempotency', () => {
  it('replays the stored response without running the handler again', async () => {
    const ctx: CallContext = { ...testCallContext(), idempotencyKey: 'key-1' };
    const first = await t.core.api.notes.create({ title: 'once', amount: 5n }, ctx);
    const second = await t.core.api.notes.create({ title: 'once', amount: 5n }, ctx);
    expect(second).toEqual(first);
    expect(second.amount).toBe(5n);
    expect(trace.filter((x) => x === 'handler:notes.create')).toHaveLength(1);
    expect(await t.core.api.notes.count({}, ctx)).toBe(1);
  });

  it('refuses the key with a different input or service', async () => {
    const ctx: CallContext = { ...testCallContext(), idempotencyKey: 'key-2' };
    await t.core.api.notes.create({ title: 'a' }, ctx);
    await expect(t.core.api.notes.create({ title: 'b' }, ctx)).rejects.toSatisfy(
      IdempotencyKeyReused.is,
    );
    await expect(t.core.api.tags.createViaNotes({ title: 'a' }, ctx)).rejects.toSatisfy(
      IdempotencyKeyReused.is,
    );
  });

  it('never returns a stored response to another actor', async () => {
    const organizationId = testOrganizationId();
    const owner: CallContext = {
      actor: testUser('owner'),
      organizationId,
      idempotencyKey: 'shared',
    };
    await t.core.api.notes.create({ title: 'mine' }, owner);
    await expect(
      t.core.api.notes.create({ title: 'mine' }, { ...owner, actor: testUser('intruder') }),
    ).rejects.toSatisfy(IdempotencyKeyReused.is);
  });

  it('checks permission before replaying', async () => {
    const ctx: CallContext = {
      actor: testUser('revoked'),
      organizationId: testOrganizationId(),
      idempotencyKey: 'k',
    };
    await t.core.api.notes.create({ title: 'x' }, ctx);
    denied.add('revoked:notes.note.create');
    await expect(t.core.api.notes.create({ title: 'x' }, ctx)).rejects.toSatisfy(Forbidden.is);
  });

  it('runs concurrent duplicates once', async () => {
    const ctx: CallContext = { ...testCallContext(), idempotencyKey: 'race' };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => t.core.api.notes.create({ title: 'race' }, ctx)),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(await t.core.api.notes.count({}, ctx)).toBe(1);
  });

  it('lets a failed call be retried with the same key', async () => {
    const ctx: CallContext = { ...testCallContext(), idempotencyKey: 'after-failure' };
    failures.create.push(new Error('transient'));
    await expect(t.core.api.notes.create({ title: 'x' }, ctx)).rejects.toThrow('transient');
    await expect(t.core.api.notes.create({ title: 'x' }, ctx)).resolves.toMatchObject({
      title: 'x',
    });
  });

  it('removes expired records on cleanup', async () => {
    await t.db.execute(
      sql`UPDATE oc_core.processed_request SET expires_at = now() - interval '1 second'`,
    );
    expect(await t.core.idempotency.cleanup()).toBeGreaterThan(0);
  });
});

describe('transaction groups', () => {
  it('commits several calls together', async () => {
    const ctx = testCallContext();
    await t.core.transaction(ctx, async (g) => {
      await t.core.api.notes.create({ title: 'one' }, g);
      await t.core.api.notes.create({ title: 'two' }, g);
    });
    expect(await t.core.api.notes.count({}, ctx)).toBe(2);
  });

  it('rolls back the whole group on error', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.transaction(ctx, async (g) => {
        await t.core.api.notes.create({ title: 'one' }, g);
        await t.core.api.notes.create({ title: 'two', fail: true }, g);
      }),
    ).rejects.toThrow('boom');
    expect(await t.core.api.notes.count({}, ctx)).toBe(0);
  });

  it('rejects calls for another organization', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.transaction(ctx, async (g) => {
        await t.core.api.notes.create(
          { title: 'x' },
          { ...g, organizationId: testOrganizationId() },
        );
      }),
    ).rejects.toSatisfy(OrganizationMismatch.is);
  });

  it('retries the whole callback on deadlock', async () => {
    const ctx = testCallContext();
    let runs = 0;
    await t.core.transaction(ctx, async (g) => {
      runs++;
      await t.core.api.notes.create({ title: `run ${runs}` }, g);
      if (runs === 1) throw Object.assign(new Error('deadlock'), { code: '40P01' });
    });
    expect(runs).toBe(2);
    expect(await t.core.api.notes.count({}, ctx)).toBe(1);
  });

  it('sets the transaction-local organization for row-level security', async () => {
    const ctx = testCallContext();
    await expect(t.core.api.notes.organizationSetting({}, ctx)).resolves.toBe(ctx.organizationId);
    const [row] = await query<{ org: string | null }>(
      t.db,
      sql`SELECT current_setting('oc.organization_id', true) AS org`,
    );
    expect(row?.org ?? '').toBe('');
  });
});

describe('extension fields', () => {
  it('stores fields namespaced by plugin and keeps PII out of customFields', async () => {
    const ctx = testCallContext();
    const note = await t.core.api.notes.create(
      { title: 'x', customFields: { tags: { color: 'red', secret: 'hidden' } } },
      ctx,
    );
    expect(note.customFields).toEqual({ tags: { color: 'red' } });
  });

  it('rejects unknown keys and namespaces', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.api.notes.create({ title: 'x', customFields: { tags: { colour: 'red' } } }, ctx),
    ).rejects.toSatisfy(ValidationFailed.is);
    await expect(
      t.core.api.notes.create({ title: 'x', customFields: { nobody: { a: 1 } } }, ctx),
    ).rejects.toSatisfy(ValidationFailed.is);
    await expect(
      t.core.api.notes.create({ title: 'x', customFields: { tags: { color: 'green' } } }, ctx),
    ).rejects.toSatisfy(ValidationFailed.is);
  });
});
