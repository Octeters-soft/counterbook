// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestCore } from '@counterbook/test-utils';
import { clock, guardCalls, orgContext, ref, setup, transfer } from './helpers.js';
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

describe('post', () => {
  it('posts a balanced multi-entry transaction and returns it', async () => {
    const ctx = orgContext();
    const tx = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-01-15',
        entries: [
          {
            account: 'ar:customer:c1',
            asset: 'USD/2',
            amount: 11500n,
            dimensions: { project: 'p1' },
          },
          { account: 'revenue:sales', asset: 'USD/2', amount: -10000n },
          { account: 'tax:output', asset: 'USD/2', amount: '-1500' },
        ],
        metadata: { source: 'invoice' },
      },
      ctx,
    );
    expect(tx.entries).toHaveLength(3);
    expect(tx.entries[0]).toMatchObject({ amount: 11500n, dimensions: { project: 'p1' } });
    expect(tx.reversalOfId).toBeNull();
    const balance = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'ar:customer:c1', asset: 'USD/2' },
      ctx,
    );
    expect(balance.posted).toBe(11500n);
  });

  it('rejects unbalanced transactions per asset', async () => {
    const ctx = orgContext();
    await expect(
      t.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref(),
          effectiveDate: '2026-01-15',
          entries: [
            { account: 'a:x', asset: 'USD/2', amount: 100n },
            { account: 'a:y', asset: 'EUR/2', amount: -100n },
          ],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_UNBALANCED' });
  });

  it('rejects bad assets, accounts, zero amounts and unknown books', async () => {
    const ctx = orgContext();
    const base = { book: 'gl', reference: ref(), effectiveDate: '2026-01-15' };
    await expect(
      t.core.api.ledger.post({ ...base, entries: transfer('a:x', 'a:y', 1n, 'USD') }, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      t.core.api.ledger.post({ ...base, entries: transfer('A:x', 'a:y', 1n) }, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      t.core.api.ledger.post({ ...base, entries: transfer('a:x', 'a:y', 0n) }, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      t.core.api.ledger.post({ ...base, book: 'nope', entries: transfer('a:x', 'a:y', 1n) }, ctx),
    ).rejects.toMatchObject({ code: 'LEDGER_BOOK_UNKNOWN' });
  });

  it('validates transaction metadata against the book schema', async () => {
    const ctx = orgContext();
    const base = {
      book: 'typed',
      effectiveDate: '2026-01-15',
      entries: transfer('a:x', 'a:y', 5n),
    };
    await expect(
      t.core.api.ledger.post({ ...base, reference: ref(), metadata: { other: 1 } }, ctx),
    ).rejects.toMatchObject({ code: 'LEDGER_METADATA_INVALID' });
    const ok = await t.core.api.ledger.post(
      { ...base, reference: ref(), metadata: { source: 'x' } },
      ctx,
    );
    expect(ok.metadata).toEqual({ source: 'x' });
  });

  it('replays an identical reference and rejects a reused one', async () => {
    const ctx = orgContext();
    const reference = ref();
    const input = {
      book: 'gl',
      reference,
      effectiveDate: '2026-01-15',
      entries: transfer('cash:main', 'bank:a', 700n),
    };
    const first = await t.core.api.ledger.post(input, ctx);
    const again = await t.core.api.ledger.post(input, ctx);
    expect(again.id).toBe(first.id);
    await expect(
      t.core.api.ledger.post({ ...input, entries: transfer('cash:main', 'bank:a', 701n) }, ctx),
    ).rejects.toMatchObject({ code: 'LEDGER_REFERENCE_REUSED' });
    const balance = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'bank:a', asset: 'USD/2' },
      ctx,
    );
    expect(balance.posted).toBe(700n);
  });

  it('replays concurrent duplicates of one reference to one transaction', async () => {
    const ctx = orgContext();
    const input = {
      book: 'gl',
      reference: ref(),
      effectiveDate: '2026-01-15',
      entries: transfer('cash:main', 'bank:a', 5n),
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => t.core.api.ledger.post(input, ctx)),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });
});

describe('reverse', () => {
  it('reverses once and links both ways', async () => {
    const ctx = orgContext();
    const original = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 40n),
      },
      ctx,
    );
    const reversal = await t.core.api.ledger.reverse(
      { transactionId: original.id, reference: ref('rev'), effectiveDate: '2026-02-02' },
      ctx,
    );
    expect(reversal.reversalOfId).toBe(original.id);
    expect(reversal.entries.map((e) => e.amount)).toEqual([40n, -40n]);
    const reloaded = await t.core.api.ledger.getTransaction({ id: original.id }, ctx);
    expect(reloaded?.reversedById).toBe(reversal.id);
    await expect(
      t.core.api.ledger.reverse({ transactionId: original.id, reference: ref('rev') }, ctx),
    ).rejects.toMatchObject({ code: 'LEDGER_ALREADY_REVERSED' });
    const y = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'a:y', asset: 'USD/2' },
      ctx,
    );
    expect(y.posted).toBe(0n);
  });

  it('lets only one of two concurrent reversals win', async () => {
    const ctx = orgContext();
    const original = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 9n),
      },
      ctx,
    );
    const results = await Promise.allSettled([
      t.core.api.ledger.reverse({ transactionId: original.id, reference: ref('r1') }, ctx),
      t.core.api.ledger.reverse({ transactionId: original.id, reference: ref('r2') }, ctx),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('immutability', () => {
  it('rejects updates and deletes of transactions and postings', async () => {
    const ctx = orgContext();
    const tx = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 3n),
      },
      ctx,
    );
    await expect(
      t.db.execute(sql`UPDATE cb_ledger.posting SET amount = 4 WHERE transaction_id = ${tx.id}`),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`DELETE FROM cb_ledger.ledger_transaction WHERE id = ${tx.id}`),
    ).rejects.toThrow();
  });

  it('corrects metadata by appending a revision', async () => {
    const ctx = orgContext();
    const tx = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 3n),
        metadata: { note: 'old' },
      },
      ctx,
    );
    const correction = {
      id: '018f3b2e-7c31-7c31-8c31-7c318c3100bb',
      transactionId: tx.id,
      metadata: { note: 'new' },
    };
    const fixed = await t.core.api.ledger.correctMetadata(correction, ctx);
    expect(fixed.metadata).toEqual({ note: 'new' });
    expect(await t.core.api.ledger.correctMetadata(correction, ctx)).toEqual(fixed);
    await expect(
      t.core.api.ledger.correctMetadata({ ...correction, metadata: { note: 'other' } }, ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('guards', () => {
  it('runs on post and reverse, and a veto leaves nothing behind', async () => {
    const ctx = orgContext();
    await expect(
      t.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref('veto'),
          effectiveDate: '2026-02-01',
          entries: transfer('a:x', 'a:y', 3n),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'TEST_VETOED' });
    const x = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'a:x', asset: 'USD/2' },
      ctx,
    );
    expect(x.posted).toBe(0n);
    const list = await t.core.api.ledger.listTransactions({ book: 'gl' }, ctx);
    expect(list.items).toHaveLength(0);

    const ok = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 3n),
      },
      ctx,
    );
    await expect(
      t.core.api.ledger.reverse({ transactionId: ok.id, reference: ref('veto') }, ctx),
    ).rejects.toMatchObject({ code: 'TEST_VETOED' });
    expect(guardCalls.map((p) => p.kind)).toEqual(['post', 'post', 'reverse']);
  });
});

describe('bounds', () => {
  it('applies account rules and explicit bounds', async () => {
    const ctx = orgContext();
    const item = 'stock:location:l1:item:i1';
    await t.core.api.ledger.post(
      {
        book: 'stock',
        reference: ref(),
        effectiveDate: '2026-03-01',
        entries: transfer('stock:supplier', item, 5_000000n, 'ITEM:i1/6'),
      },
      ctx,
    );
    await expect(
      t.core.api.ledger.post(
        {
          book: 'stock',
          reference: ref(),
          effectiveDate: '2026-03-02',
          entries: transfer(item, 'stock:consumed', 6_000000n, 'ITEM:i1/6'),
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: 'LEDGER_BOUNDS_EXCEEDED',
      params: { bound: 'min', limit: '0', resulting: '-1000000' },
    });

    await t.core.api.ledger.setAccount(
      { book: 'gl', address: 'bank:capped', bounds: { max: '100' } },
      ctx,
    );
    await expect(
      t.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref(),
          effectiveDate: '2026-03-02',
          entries: transfer('equity:x', 'bank:capped', 101n),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED', params: { bound: 'max' } });
    await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-03-02',
        entries: transfer('equity:x', 'bank:capped', 100n),
      },
      ctx,
    );
  });

  it('never lets parallel issues drive a bounded account negative', async () => {
    const ctx = orgContext();
    const item = 'stock:location:l1:item:hot';
    await t.core.api.ledger.post(
      {
        book: 'stock',
        reference: ref(),
        effectiveDate: '2026-03-01',
        entries: transfer('stock:supplier', item, 10n, 'ITEM:hot/0'),
      },
      ctx,
    );
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        t.core.api.ledger.post(
          {
            book: 'stock',
            reference: ref(),
            effectiveDate: '2026-03-02',
            entries: transfer(item, 'stock:consumed', 1n, 'ITEM:hot/0'),
          },
          ctx,
        ),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(10);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED' });
      }
    }
    const b = await t.core.api.ledger.getBalance(
      { book: 'stock', account: item, asset: 'ITEM:hot/0' },
      ctx,
    );
    expect(b.posted).toBe(0n);
  });
});

describe('organization isolation', () => {
  it('keeps every read and write inside the caller organization', async () => {
    const a = orgContext();
    const b = orgContext();
    const tx = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 3n),
      },
      a,
    );
    const hold = await t.core.api.ledger.hold(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:z', 2n),
      },
      a,
    );
    expect(await t.core.api.ledger.getTransaction({ id: tx.id }, b)).toBeNull();
    expect(
      await t.core.api.ledger.getTransactionByReference({ book: 'gl', reference: tx.reference }, b),
    ).toBeNull();
    expect(await t.core.api.ledger.getHold({ id: hold.id }, b)).toBeNull();
    await expect(
      t.core.api.ledger.reverse({ transactionId: tx.id, reference: ref() }, b),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.core.api.ledger.commitHold(
        { holdId: hold.id, reference: ref(), effectiveDate: '2026-02-02' },
        b,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.core.api.ledger.voidHold({ holdId: hold.id, reference: ref() }, b),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.core.api.ledger.correctMetadata({ transactionId: tx.id, metadata: {} }, b),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await t.core.api.ledger.balances({ book: 'gl' }, b)).toEqual([]);
    expect((await t.core.api.ledger.listTransactions({ book: 'gl' }, b)).items).toEqual([]);
    expect((await t.core.api.ledger.listHolds({ book: 'gl' }, b)).items).toEqual([]);
    expect((await t.core.api.ledger.listPostings({ book: 'gl', account: 'a:x' }, b)).items).toEqual(
      [],
    );
    const same = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: tx.reference,
        effectiveDate: '2026-02-01',
        entries: transfer('a:x', 'a:y', 99n),
      },
      b,
    );
    expect(same.id).not.toBe(tx.id);
    expect(
      (await t.core.api.ledger.balances({ book: 'gl', accountPrefix: 'a:y' }, a))[0]?.posted,
    ).toBe(3n);
  });
});

describe('default dates', () => {
  it('dates an undated reversal from the clock and replays it after the date changes', async () => {
    const ctx = orgContext();
    const original = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-02-01',
        entries: transfer('bank:x', 'income:x', 5n),
      },
      ctx,
    );
    const reference = ref('rev');
    try {
      clock.today = '2026-03-01';
      const first = await t.core.api.ledger.reverse({ transactionId: original.id, reference }, ctx);
      expect(first.effectiveDate).toBe('2026-03-01');
      clock.today = '2026-03-02';
      const retry = await t.core.api.ledger.reverse({ transactionId: original.id, reference }, ctx);
      expect(retry.id).toBe(first.id);
    } finally {
      clock.today = null;
    }
  });
});
