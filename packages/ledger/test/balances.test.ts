// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallContext } from '@counterbook/core';
import type { TestCore } from '@counterbook/test-utils';
import { orgContext, ref, rollupAll, setup, systemContext, transfer } from './helpers.js';
import type { Plugins } from './helpers.js';

let t: TestCore<Plugins>;

beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

async function seed(ctx: CallContext) {
  const rows: [string, string, bigint, Record<string, string>][] = [
    ['2026-01-05', 'bank:a', 100n, { project: 'p1', site: 's1' }],
    ['2026-01-20', 'bank:a', 50n, { project: 'p2', site: 's1' }],
    ['2026-02-03', 'bank:b', 30n, { project: 'p1' }],
    ['2026-02-28', 'bank:a', -20n, { project: 'p1', site: 's2' }],
  ];
  for (const [date, account, amount, dimensions] of rows) {
    await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: date,
        entries: [
          { account, asset: 'USD/2', amount, dimensions },
          { account: 'equity:owner', asset: 'USD/2', amount: -amount, dimensions },
        ],
      },
      ctx,
    );
  }
}

async function balances(ctx: CallContext) {
  const bank = (account: string, extra: object = {}) =>
    t.core.api.ledger
      .getBalance({ book: 'gl', account, asset: 'USD/2', ...extra }, ctx)
      .then((b) => b.posted);
  return {
    a: await bank('bank:a'),
    aJan: await bank('bank:a', { asOf: '2026-01-31' }),
    aP1: await bank('bank:a', { dimensions: { project: 'p1' } }),
    aS1: await bank('bank:a', { dimensions: { site: 's1' } }),
    aP1S2: await bank('bank:a', { dimensions: { project: 'p1', site: 's2' } }),
    aP1Jan: await bank('bank:a', { dimensions: { project: 'p1' }, asOf: '2026-01-31' }),
    trial: (await t.core.api.ledger.balances({ book: 'gl' }, ctx)).map((b) => [
      b.account,
      b.posted,
    ]),
    banks: (await t.core.api.ledger.balances({ book: 'gl', accountPrefix: 'bank:' }, ctx)).length,
  };
}

const expected = {
  a: 130n,
  aJan: 150n,
  aP1: 80n,
  aS1: 150n,
  aP1S2: -20n,
  aP1Jan: 100n,
  trial: [
    ['bank:a', 130n],
    ['bank:b', 30n],
    ['equity:owner', -160n],
  ],
  banks: 2,
};

describe('balances', () => {
  it('give the same answers before, during and after the rollup', async () => {
    const ctx = orgContext();
    await seed(ctx);
    expect(await balances(ctx)).toEqual(expected);
    const sys = systemContext(ctx.organizationId ?? '');
    await t.core.api.ledger.rollup({ batchSize: 3 }, sys);
    expect(await balances(ctx)).toEqual(expected);
    await rollupAll(t, ctx);
    expect(await t.core.api.ledger.lag({}, sys)).toEqual({ postings: 0, holdLines: 0 });
    expect(await balances(ctx)).toEqual(expected);
    await seed(ctx);
    const doubled = await balances(ctx);
    expect(doubled.a).toBe(260n);
    expect(doubled.aP1).toBe(160n);
  });

  it('roll up per day and per listed dimension only', async () => {
    const ctx = orgContext();
    await seed(ctx);
    await rollupAll(t, ctx);
    const rows = await t.db.execute(
      sql`SELECT dimension_key AS dimension, count(*)::int AS n FROM oc_ledger.daily_balance_by_dimension
           WHERE organization_id = ${ctx.organizationId} GROUP BY dimension`,
    );
    expect(rows.rows).toEqual([{ dimension: 'project', n: 8 }]);
  });

  it('count a backdated posting in earlier as-of balances', async () => {
    const ctx = orgContext();
    await seed(ctx);
    await rollupAll(t, ctx);
    await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2025-12-31',
        entries: transfer('equity:owner', 'bank:a', 5n),
      },
      ctx,
    );
    const jan = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'bank:a', asset: 'USD/2', asOf: '2026-01-01' },
      ctx,
    );
    expect(jan.posted).toBe(5n);
  });
});

const A = 'acct:00000000-0000-4000-8000-00000000000a';
const B = 'acct:00000000-0000-4000-8000-00000000000b';
const R = 'acct:00000000-0000-4000-8000-00000000000c';
const P1 = `${A}:party:00000000-0000-4000-8000-0000000000a1`;
const P2 = `${A}:party:00000000-0000-4000-8000-0000000000a2`;
const D1 = `${P1}:dr:00000000-0000-4000-8000-0000000000d1`;
const D2 = `${P1}:dr:00000000-0000-4000-8000-0000000000d2`;

async function seedOpenItems(ctx: CallContext) {
  const rows: [string, string, string, bigint, Record<string, string>][] = [
    ['2026-01-10', R, D1, 100n, { project: 'p1', site: 's1' }],
    ['2026-01-15', R, D2, 50n, { project: 'p2', site: 's1' }],
    ['2026-02-01', R, P2, 30n, { project: 'p1' }],
    ['2026-02-10', D1, B, 100n, { project: 'p1', site: 's2' }],
  ];
  for (const [date, from, to, amount, dimensions] of rows) {
    await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: date,
        entries: transfer(from, to, amount).map((e) => ({ ...e, dimensions })),
      },
      ctx,
    );
  }
}

async function groupedReads(ctx: CallContext) {
  const read = async (input: object) =>
    (await t.core.api.ledger.balances({ book: 'gl', ...input }, ctx)).map((b) => [
      b.account,
      b.posted,
      b.pendingIn,
      b.pendingOut,
    ]);
  return {
    trial: await read({ groupDepth: 2 }),
    trialJan: await read({ groupDepth: 2, asOf: '2026-01-31' }),
    parties: await read({ groupDepth: 4, accountPrefix: `${A}:` }),
    items: await read({ accountPrefix: A }),
    open: await read({ accountPrefix: A, nonZero: true }),
    openTrial: await read({ groupDepth: 2, nonZero: true }),
    p1: await read({ groupDepth: 2, dimensions: { project: 'p1' } }),
    p1Open: await read({
      accountPrefix: A,
      groupDepth: 4,
      nonZero: true,
      dimensions: { project: 'p1' },
    }),
    s1: await read({ groupDepth: 2, dimensions: { site: 's1' } }),
    s2Open: await read({ accountPrefix: A, nonZero: true, dimensions: { site: 's2' } }),
    pending: await read({ accountPrefix: 'held:', groupDepth: 1 }),
    pendingOpen: await read({ accountPrefix: 'held:', nonZero: true }),
  };
}

const groupedExpected = {
  trial: [
    [A, 80n, 0n, 0n],
    [B, 100n, 0n, 0n],
    [R, -180n, 0n, 0n],
    ['held:a', 0n, 0n, -5n],
    ['held:b', 0n, 5n, 0n],
  ],
  trialJan: [
    [A, 150n, 0n, 0n],
    [R, -150n, 0n, 0n],
  ],
  parties: [
    [P1, 50n, 0n, 0n],
    [P2, 30n, 0n, 0n],
  ],
  items: [
    [A, 0n, 0n, 0n],
    [P1, 0n, 0n, 0n],
    [D1, 0n, 0n, 0n],
    [D2, 50n, 0n, 0n],
    [P2, 30n, 0n, 0n],
  ],
  open: [
    [D2, 50n, 0n, 0n],
    [P2, 30n, 0n, 0n],
  ],
  openTrial: [
    [A, 80n, 0n, 0n],
    [B, 100n, 0n, 0n],
    [R, -180n, 0n, 0n],
    ['held:a', 0n, 0n, -5n],
    ['held:b', 0n, 5n, 0n],
  ],
  p1: [
    [A, 30n, 0n, 0n],
    [B, 100n, 0n, 0n],
    [R, -130n, 0n, 0n],
  ],
  p1Open: [[P2, 30n, 0n, 0n]],
  s1: [
    [A, 150n, 0n, 0n],
    [R, -150n, 0n, 0n],
  ],
  s2Open: [[D1, -100n, 0n, 0n]],
  pending: [['held', 0n, 5n, -5n]],
  pendingOpen: [
    ['held:a', 0n, 0n, -5n],
    ['held:b', 0n, 5n, 0n],
  ],
};

describe('grouped and non-zero balances', () => {
  it('aggregate by address segments in every rollup state', async () => {
    const ctx = orgContext();
    await seedOpenItems(ctx);
    for (const [from, to] of [
      [A, P1],
      [P1, A],
    ] as const) {
      await t.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref(),
          effectiveDate: '2026-01-01',
          entries: transfer(from, to, 7n),
        },
        ctx,
      );
    }
    await t.core.api.ledger.hold(
      {
        book: 'gl',
        reference: ref('hold'),
        effectiveDate: '2026-02-01',
        entries: transfer('held:a', 'held:b', 5n),
      },
      ctx,
    );
    expect(await groupedReads(ctx)).toEqual(groupedExpected);
    const sys = systemContext(ctx.organizationId ?? '');
    await t.core.api.ledger.rollup({ batchSize: 3 }, sys);
    expect(await groupedReads(ctx)).toEqual(groupedExpected);
    await t.core.api.ledger.rollup({ batchSize: 2 }, sys);
    expect(await groupedReads(ctx)).toEqual(groupedExpected);
    await rollupAll(t, ctx);
    expect(await groupedReads(ctx)).toEqual(groupedExpected);
  });
});

describe('listPostings by prefix', () => {
  it('pages through postings under an address prefix', async () => {
    const ctx = orgContext();
    await seedOpenItems(ctx);
    const page = (input: object) =>
      t.core.api.ledger.listPostings({ book: 'gl', accountPrefix: P1, ...input }, ctx);
    const all = await page({});
    expect(all.items.map((p) => [p.account, p.amount])).toEqual([
      [D1, 100n],
      [D2, 50n],
      [D1, -100n],
    ]);
    expect(all.next).toBeNull();
    const first = await page({ limit: 2 });
    expect(first.items).toEqual(all.items.slice(0, 2));
    expect(first.next).not.toBeNull();
    const second = await page({ limit: 2, after: first.next ?? undefined });
    expect(second.items).toEqual(all.items.slice(2));
    expect(second.next).toBeNull();
    const feb = await page({ from: '2026-02-01', dimensions: { project: 'p1' } });
    expect(feb.items.map((p) => [p.account, p.amount])).toEqual([[D1, -100n]]);
    expect((await page({ account: D2 })).items.map((p) => p.amount)).toEqual([50n]);
    expect((await page({ accountPrefix: `${A}:` })).items).toHaveLength(4);
  });

  it('treats LIKE wildcards in the prefix literally', async () => {
    const ctx = orgContext();
    await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-01-01',
        entries: transfer('a_b:x', 'axb:x', 1n),
      },
      ctx,
    );
    const items = await t.core.api.ledger.listPostings({ book: 'gl', accountPrefix: 'a_b' }, ctx);
    expect(items.items.map((p) => p.account)).toEqual(['a_b:x']);
    const balances = await t.core.api.ledger.balances(
      { book: 'gl', accountPrefix: 'a_', groupDepth: 1 },
      ctx,
    );
    expect(balances.map((b) => [b.account, b.posted])).toEqual([['a_b', -1n]]);
  });
});

describe('monitors', () => {
  it('fire once per crossing, from the rollup worker', async () => {
    const ctx = orgContext();
    const sys = systemContext(ctx.organizationId ?? '');
    await t.core.api.ledger.setMonitor(
      { book: 'gl', accountPrefix: 'bank:', asset: 'USD/2', operator: 'gte', threshold: 100n },
      ctx,
    );
    const crossings = async () => {
      await rollupAll(t, ctx);
      const rows = await t.db.execute(
        sql`SELECT count(*)::int AS n FROM oc_core.event_log
             WHERE organization_id = ${ctx.organizationId} AND type = 'ledger.balance.thresholdCrossed'`,
      );
      return (rows.rows[0] as { n: number }).n;
    };
    const move = (amount: bigint) =>
      t.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref(),
          effectiveDate: '2026-03-01',
          entries: transfer('equity:owner', 'bank:a', amount),
        },
        ctx,
      );
    await move(60n);
    expect(await crossings()).toBe(0);
    await move(60n);
    expect(await crossings()).toBe(1);
    await move(10n);
    expect(await crossings()).toBe(1);
    await move(-100n);
    expect(await crossings()).toBe(1);
    await move(100n);
    expect(await crossings()).toBe(2);
    expect((await t.core.api.ledger.rollup({}, sys)).thresholdsCrossed).toBe(0);
  });
});

describe('hash chain', () => {
  it('chains a flagged book and detects tampering', async () => {
    const ctx = orgContext();
    for (let i = 1; i <= 5; i++) {
      await t.core.api.ledger.post(
        {
          book: 'chained',
          reference: ref(),
          effectiveDate: '2026-03-01',
          entries: transfer('a:x', 'a:y', BigInt(i)),
          metadata: { i },
        },
        ctx,
      );
    }
    const plain = await t.core.api.ledger.post(
      {
        book: 'gl',
        reference: ref(),
        effectiveDate: '2026-03-01',
        entries: transfer('a:x', 'a:y', 1n),
      },
      ctx,
    );
    expect(plain.hash).toBeNull();
    expect(await t.core.api.ledger.verifyChain({ book: 'chained' }, ctx)).toEqual({
      ok: true,
      checked: 5,
      firstMismatch: null,
    });
    const list = await t.core.api.ledger.listTransactions({ book: 'chained' }, ctx);
    const target = list.items[2];
    await t.core.api.ledger.correctMetadata(
      { transactionId: target?.id ?? '', metadata: { i: 99 } },
      ctx,
    );
    expect((await t.core.api.ledger.verifyChain({ book: 'chained' }, ctx)).ok).toBe(true);

    const client = await t.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `UPDATE oc_ledger.posting SET amount = amount * 10 WHERE transaction_id = $1`,
        [target?.id],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const result = await t.core.api.ledger.verifyChain({ book: 'chained' }, ctx);
    expect(result.ok).toBe(false);
    expect(result.firstMismatch).toBe(target?.id);
  });
});

describe('automatic rollup', () => {
  it('runs after commit through the event dispatcher', async () => {
    const auto = await setup({ autoRollup: true, poolSize: 10 });
    try {
      const ctx = orgContext();
      await auto.core.api.ledger.post(
        {
          book: 'gl',
          reference: ref(),
          effectiveDate: '2026-03-01',
          entries: transfer('a:x', 'a:y', 7n),
        },
        ctx,
      );
      const sys = systemContext(ctx.organizationId ?? '');
      const deadline = Date.now() + 10_000;
      for (;;) {
        await auto.core.events.drain({ ignoreBackoff: true, waitForHorizonMs: 10_000 });
        const lag = await auto.core.api.ledger.lag({}, sys);
        if (lag.postings === 0) break;
        if (Date.now() > deadline) throw new Error('rollup did not run');
        await auto.core.api.ledger.post(
          {
            book: 'gl',
            reference: ref(),
            effectiveDate: '2026-03-01',
            entries: transfer('a:x', 'a:y', 1n),
          },
          ctx,
        );
      }
      const rolled = await auto.db.execute(
        sql`SELECT sum(posted_amount)::text AS s FROM oc_ledger.daily_balance
             WHERE organization_id = ${ctx.organizationId} AND account = 'a:y'`,
      );
      expect(BigInt((rolled.rows[0] as { s: string }).s)).toBeGreaterThanOrEqual(7n);
    } finally {
      await auto.close();
    }
  });
});

describe('dimension rollup added later', () => {
  it('reads raw postings until the rollup rebuilds a newly listed dimension', async () => {
    const ctx = orgContext();
    await seed(ctx);
    await rollupAll(t, ctx);
    // As if `project` was listed only after these postings were rolled up.
    await t.db.execute(
      sql`DELETE FROM oc_ledger.daily_balance_by_dimension WHERE organization_id = ${ctx.organizationId}`,
    );
    await t.db.execute(
      sql`UPDATE oc_ledger.daily_balance_progress SET dimensions = '[]' WHERE organization_id = ${ctx.organizationId}`,
    );
    expect(await balances(ctx)).toEqual(expected);
    await rollupAll(t, ctx);
    const rows = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM oc_ledger.daily_balance_by_dimension
           WHERE organization_id = ${ctx.organizationId}`,
    );
    expect(rows.rows).toEqual([{ n: 8 }]);
    expect(await balances(ctx)).toEqual(expected);
    await seed(ctx);
    expect((await balances(ctx)).aP1).toBe(160n);
  });
});
