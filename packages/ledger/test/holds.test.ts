// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestCore } from '@counterbook/test-utils';
import {
  guardCalls,
  orgContext,
  ref,
  rollupAll,
  setup,
  systemContext,
  transfer,
} from './helpers.js';
import type { Plugins } from './helpers.js';

let t: TestCore<Plugins>;

beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  guardCalls.length = 0;
});

const LINE = 'budget:line:l1';
const COMMITTED = 'budget:committed:l1';

async function fundBudget(ctx: Parameters<typeof t.core.api.ledger.post>[1], amount: bigint) {
  await t.core.api.ledger.post(
    {
      book: 'budget',
      reference: ref('fund'),
      effectiveDate: '2026-01-01',
      entries: transfer('budget:source', LINE, amount),
    },
    ctx,
  );
}

async function balance(ctx: Parameters<typeof t.core.api.ledger.post>[1], account: string) {
  return t.core.api.ledger.getBalance({ book: 'budget', account, asset: 'USD/2' }, ctx);
}

describe('holds', () => {
  it('reserves availability without changing posted balances', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 600n),
      },
      ctx,
    );
    expect(hold.status).toBe('pending');
    expect(hold.entries.map((e) => e.remaining)).toEqual([-600n, 600n]);
    const line = await balance(ctx, LINE);
    expect(line).toMatchObject({ posted: 1000n, pendingOut: -600n, available: 400n });
    const committed = await balance(ctx, COMMITTED);
    expect(committed).toMatchObject({ posted: 0n, pendingIn: 600n });
  });

  it('refuses a hold beyond availability, counting other holds', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 600n),
      },
      ctx,
    );
    await expect(
      t.core.api.ledger.hold(
        {
          book: 'budget',
          reference: ref('po'),
          effectiveDate: '2026-02-01',
          entries: transfer(LINE, COMMITTED, 401n),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED' });
    await expect(
      t.core.api.ledger.post(
        {
          book: 'budget',
          reference: ref(),
          effectiveDate: '2026-02-01',
          entries: transfer(LINE, 'budget:spent', 401n),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED' });
  });

  it('commits in parts, then completes', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 600n),
      },
      ctx,
    );
    const first = await t.core.api.ledger.commitHold(
      {
        holdId: hold.id,
        reference: ref('bill'),
        effectiveDate: '2026-02-10',
        amounts: { 'USD/2': '250' },
      },
      ctx,
    );
    expect(first.holdId).toBe(hold.id);
    expect(first.entries.map((e) => e.amount)).toEqual([-250n, 250n]);
    expect(await balance(ctx, LINE)).toMatchObject({
      posted: 750n,
      pendingOut: -350n,
      available: 400n,
    });
    const mid = await t.core.api.ledger.getHold({ id: hold.id }, ctx);
    expect(mid?.status).toBe('pending');
    expect(mid?.entries.map((e) => e.remaining)).toEqual([-350n, 350n]);

    await expect(
      t.core.api.ledger.commitHold(
        {
          holdId: hold.id,
          reference: ref('bill'),
          effectiveDate: '2026-02-11',
          amounts: { 'USD/2': '351' },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_HOLD_EXCEEDED' });
    await t.core.api.ledger.commitHold(
      { holdId: hold.id, reference: ref('bill'), effectiveDate: '2026-02-11' },
      ctx,
    );
    const done = await t.core.api.ledger.getHold({ id: hold.id }, ctx);
    expect(done?.status).toBe('committed');
    expect(await balance(ctx, LINE)).toMatchObject({
      posted: 400n,
      pendingOut: 0n,
      available: 400n,
    });
    expect(await balance(ctx, COMMITTED)).toMatchObject({ posted: 600n, pendingIn: 0n });
    await expect(
      t.core.api.ledger.voidHold({ holdId: hold.id, reference: ref() }, ctx),
    ).rejects.toMatchObject({ code: 'LEDGER_HOLD_NOT_PENDING' });
  });

  it('splits a partial commit over several entries and still balances', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: [
          { account: LINE, asset: 'USD/2', amount: -100n },
          { account: 'budget:committed:a', asset: 'USD/2', amount: 33n },
          { account: 'budget:committed:b', asset: 'USD/2', amount: 67n },
        ],
      },
      ctx,
    );
    const tx = await t.core.api.ledger.commitHold(
      { holdId: hold.id, reference: ref(), effectiveDate: '2026-02-02', amounts: { 'USD/2': 10n } },
      ctx,
    );
    expect(tx.entries.reduce((s, e) => s + e.amount, 0n)).toBe(0n);
    expect(tx.entries.map((e) => e.amount)).toEqual([-10n, 3n, 7n]);
  });

  it('voids what remains and frees availability', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 600n),
      },
      ctx,
    );
    await t.core.api.ledger.commitHold(
      {
        holdId: hold.id,
        reference: ref(),
        effectiveDate: '2026-02-02',
        amounts: { 'USD/2': 100n },
      },
      ctx,
    );
    const reference = ref('void');
    const voided = await t.core.api.ledger.voidHold({ holdId: hold.id, reference }, ctx);
    expect(voided.status).toBe('voided');
    const replay = await t.core.api.ledger.voidHold({ holdId: hold.id, reference }, ctx);
    expect(replay.status).toBe('voided');
    expect(await balance(ctx, LINE)).toMatchObject({
      posted: 900n,
      pendingOut: 0n,
      available: 900n,
    });
    expect(guardCalls.map((p) => p.kind)).toEqual(['post', 'hold', 'commitHold', 'voidHold']);
  });

  it('expires due holds through the rollup worker and refuses to commit them', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 600n),
        expiresAt: new Date(Date.now() + 150),
      },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 200));
    await expect(
      t.core.api.ledger.commitHold(
        { holdId: hold.id, reference: ref(), effectiveDate: '2026-02-02' },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_HOLD_EXPIRED' });
    const result = await t.core.api.ledger.rollup({}, systemContext(ctx.organizationId ?? ''));
    expect(result.expiredHolds).toBe(1);
    expect((await t.core.api.ledger.getHold({ id: hold.id }, ctx))?.status).toBe('expired');
    expect(await balance(ctx, LINE)).toMatchObject({ available: 1000n, pendingOut: 0n });
    await rollupAll(t, ctx);
    expect(await balance(ctx, LINE)).toMatchObject({ available: 1000n, pendingOut: 0n });
  });

  it('never over-commits under concurrent partial commits', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 100n),
      },
      ctx,
    );
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, () =>
        t.core.api.ledger.commitHold(
          {
            holdId: hold.id,
            reference: ref(),
            effectiveDate: '2026-02-02',
            amounts: { 'USD/2': 10n },
          },
          ctx,
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(await balance(ctx, COMMITTED)).toMatchObject({ posted: 100n, pendingIn: 0n });
    expect((await t.core.api.ledger.getHold({ id: hold.id }, ctx))?.status).toBe('committed');
  });
});

describe('hold edge cases', () => {
  it('refuses a commit of nothing and dates a void as asked', async () => {
    const ctx = orgContext();
    await fundBudget(ctx, 1000n);
    const hold = await t.core.api.ledger.hold(
      {
        book: 'budget',
        reference: ref('po'),
        effectiveDate: '2026-02-01',
        entries: transfer(LINE, COMMITTED, 300n),
      },
      ctx,
    );
    await expect(
      t.core.api.ledger.commitHold(
        {
          holdId: hold.id,
          reference: ref(),
          effectiveDate: '2026-02-02',
          amounts: { 'USD/2': 0n },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    guardCalls.length = 0;
    await t.core.api.ledger.voidHold(
      { holdId: hold.id, reference: ref('void'), effectiveDate: '2026-02-05' },
      ctx,
    );
    expect(guardCalls.map((p) => [p.kind, p.effectiveDate])).toEqual([['voidHold', '2026-02-05']]);
  });
});
