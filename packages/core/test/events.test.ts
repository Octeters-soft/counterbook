// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { contribute, definePlugin, eventTransportsPoint, query } from '@counterbook/core';
import type { EmittedEvent } from '@counterbook/core';
import { allowAllAuthorizer, createTestCore, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import {
  asyncControl,
  delivered,
  notesPlugin,
  resetFixtures,
  tagsPlugin,
} from './fixtures/plugins.js';

const transported: EmittedEvent[] = [];
const transportPlugin = definePlugin({
  id: 'bus',
  version: '0.1.0',
  contributes: [
    contribute(eventTransportsPoint, {
      id: 'memory',
      deliver: (e: EmittedEvent) => {
        transported.push(e);
        return Promise.resolve();
      },
    }),
  ],
});

const plugins = [notesPlugin(), tagsPlugin(), transportPlugin, allowAllAuthorizer()] as const;
// Delivery waits for every older open transaction on the server, and other test files share
// the server: give it time on a busy machine instead of the 2-second default.
const HORIZON = { waitForHorizonMs: 10_000 } as const;
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    events: { maxAttempts: 3, backoffBaseMs: 60_000 },
    outbox: { retentionMs: 0 },
    poolSize: 20,
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  resetFixtures();
  transported.length = 0;
  await t.core.events.drain({ ignoreBackoff: true, ...HORIZON });
  resetFixtures();
  transported.length = 0;
});

describe('async delivery', () => {
  it('delivers committed events after commit, with revived payload types', async () => {
    const ctx = testCallContext();
    const note = await t.core.api.notes.create({ title: 'hi', amount: 7n }, ctx);
    expect(delivered).toHaveLength(0);
    await t.core.events.drain(HORIZON);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.payload).toEqual({ id: note.id, title: 'hi', amount: 7n });
    expect(delivered[0]?.organizationId).toBe(ctx.organizationId);
    expect(transported.map((e) => e.type)).toEqual(['notes.note.created']);
  });

  it('delivers an event held back by an older transaction that commits during the drain', async () => {
    // Each round has a 20% chance of the commit landing between a pass and the check that follows
    // it, so a drain that checks after its pass misses at least once in 40 rounds, all but surely.
    for (let round = 0; round < 40; round++) {
      resetFixtures();
      const older = await t.pool.connect();
      try {
        await older.query('BEGIN');
        await older.query('SELECT txid_current()');
        await t.core.api.notes.create({ title: `round ${String(round)}` }, testCallContext());
        const drained = t.core.events.drain(HORIZON);
        await new Promise((done) => setTimeout(done, Math.random() * 6));
        await older.query('COMMIT');
        await drained;
        expect(delivered, `round ${String(round)}`).toHaveLength(1);
      } finally {
        older.release();
      }
      await t.core.events.drain(HORIZON);
    }
  });

  it('emits nothing for a rolled-back call', async () => {
    await expect(
      t.core.api.notes.create({ title: 'x', fail: true }, testCallContext()),
    ).rejects.toThrow();
    expect(await t.core.events.drain(HORIZON)).toBe(0);
    expect(delivered).toHaveLength(0);
  });

  it('retries a failing listener, then marks it dead and emits core.delivery.failed', async () => {
    asyncControl.alwaysFail = true;
    const ctx = testCallContext();
    await t.core.api.notes.create({ title: 'doomed' }, ctx);
    await t.core.events.drain({ ignoreBackoff: true, waitForHorizonMs: 10_000 });
    const rows = await query<{ status: string; attempts: number }>(
      t.db,
      sql`SELECT status, attempts FROM cb_core.event_delivery
           WHERE listener_id = 'tags:collect' AND organization_id = ${ctx.organizationId}`,
    );
    expect(rows).toEqual([{ status: 'dead', attempts: 3 }]);
    expect(transported.map((e) => e.type)).toContain('core.delivery.failed');
    const failed = transported.find((e) => e.type === 'core.delivery.failed');
    expect(failed?.payload).toMatchObject({ listenerId: 'tags:collect', attempts: 3 });
  });

  it('blocks only the failing listener for that organization, in order', async () => {
    asyncControl.failTimes = 1;
    const ctx = testCallContext();
    await t.core.api.notes.create({ title: 'first' }, ctx);
    await t.core.api.notes.create({ title: 'second' }, ctx);
    // Other test files share the Postgres cluster; give their open transactions time to clear the
    // snapshot horizon.
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(delivered).toHaveLength(0);
    expect(transported).toHaveLength(2);
    await t.core.events.drain({ ignoreBackoff: true, waitForHorizonMs: 10_000 });
    expect(delivered.map((e) => (e.payload as { title: string }).title)).toEqual([
      'first',
      'second',
    ]);
  });

  it('reaches a due queue even when more than 200 earlier queues are backing off', async () => {
    const orgs = Array.from({ length: 202 }, () => testCallContext());
    for (const ctx of orgs) await t.core.api.notes.create({ title: 'q' }, ctx);
    const rows = await query<{ listener_id: string; organization_id: string }>(
      t.db,
      sql`SELECT listener_id, organization_id FROM cb_core.event_delivery
           WHERE status = 'pending' ORDER BY listener_id, organization_id`,
    );
    expect(rows.length).toBeGreaterThan(200);
    const last = rows.at(-1);
    if (!last) throw new Error('unreachable');
    await t.db.execute(
      sql`UPDATE cb_core.event_delivery SET next_attempt_at = now() + interval '1 hour'
           WHERE status = 'pending'
             AND NOT (listener_id = ${last.listener_id} AND organization_id = ${last.organization_id})`,
    );
    expect(await t.core.events.drain(HORIZON)).toBe(1);
    const [done] = await query<{ status: string }>(
      t.db,
      sql`SELECT status FROM cb_core.event_delivery
           WHERE listener_id = ${last.listener_id} AND organization_id = ${last.organization_id}`,
    );
    expect(done?.status).toBe('done');
  });

  it('delivers every event exactly once, in a stable order, under concurrent writers', async () => {
    const orgs = [testCallContext(), testCallContext(), testCallContext()];
    await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const ctx = orgs[i % orgs.length];
        if (!ctx) throw new Error('unreachable');
        return t.core.api.notes.create({ title: `n${i}` }, ctx);
      }),
    );
    await t.core.events.drain(HORIZON);
    expect(delivered).toHaveLength(60);
    expect(new Set(delivered.map((e) => e.id)).size).toBe(60);
    for (const ctx of orgs) {
      const got = delivered.filter((e) => e.organizationId === ctx.organizationId).map((e) => e.id);
      const expected = await query<{ id: string }>(
        t.db,
        sql`SELECT id FROM cb_core.event_log
             WHERE organization_id = ${ctx.organizationId} AND type = 'notes.note.created'
             ORDER BY db_transaction_id, sequence_no`,
      );
      expect(got).toEqual(expected.map((r) => r.id));
    }
  });

  it('pauses while an older writing transaction runs, reports it, and resumes', async () => {
    const blocker = new pg.Client({ connectionString: t.url });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_current_xact_id()');
      const ctx = testCallContext();
      await t.core.api.notes.create({ title: 'held' }, ctx);
      expect(await t.core.events.drain({ waitForHorizonMs: 200 })).toBe(0);
      const lag = await t.core.events.lag();
      expect(lag.heldBackDeliveries).toBeGreaterThan(0);
      expect(lag.oldestBlockingTransaction?.kind).toBe('session');
      await blocker.query('COMMIT');
      await t.core.events.drain(HORIZON);
      expect(delivered.map((e) => (e.payload as { title: string }).title)).toEqual(['held']);
    } finally {
      await blocker.end();
    }
  });

  it('cleans up delivered events after the retention', async () => {
    await t.core.api.notes.create({ title: 'old' }, testCallContext());
    await t.core.events.drain(HORIZON);
    expect(await t.core.events.cleanup()).toBeGreaterThan(0);
    const [row] = await query<{ n: number }>(
      t.db,
      sql`SELECT count(*)::int AS n FROM cb_core.event_log e
           WHERE EXISTS (SELECT 1 FROM cb_core.event_delivery d WHERE d.event_id = e.id AND d.status <> 'pending')`,
    );
    expect(row?.n).toBe(0);
  });

  it('delivers in the background once started (LISTEN/NOTIFY wake-up)', async () => {
    await t.core.start();
    try {
      await t.core.api.notes.create({ title: 'live' }, testCallContext());
      await expect.poll(() => delivered.length, { timeout: 5000 }).toBe(1);
    } finally {
      await t.core.stop();
    }
  });
});
