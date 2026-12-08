// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { appendFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallContext } from '@counterbook/core';
import type { TestCore } from '@counterbook/test-utils';
import { orgContext, ref, rollupAll, setup, systemContext } from '../test/helpers.js';
import type { Plugins } from '../test/helpers.js';

const SECONDS = Number(process.env.COUNTERBOOK_BENCH_SECONDS ?? 15);
const WORKERS = Number(process.env.COUNTERBOOK_BENCH_WORKERS ?? 32);
const ENFORCE = process.env.COUNTERBOOK_BENCH_ENFORCE !== 'false';
const results: Record<string, unknown> = {
  // Change feeds are not built yet, so this benchmark is listed but not run.
  changesSince: { ran: false, reason: 'change feeds are not built yet' },
};

let t: TestCore<Plugins>;

beforeAll(async () => {
  t = await setup({ poolSize: WORKERS + 8 });
});
afterAll(async () => {
  const report = JSON.stringify(results, null, 2);
  console.log(`LEDGER BENCH ${report}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    await appendFile(
      summary,
      `## Ledger benchmarks${ENFORCE ? '' : ' (report only)'}\n\n\`\`\`json\n${report}\n\`\`\`\n`,
    );
  }
  await t.close();
});

async function throughput(
  ctx: CallContext,
  seconds: number,
  entries: (
    worker: number,
    i: number,
  ) => { book: string; entries: { account: string; asset: string; amount: bigint }[] },
): Promise<{
  transactions: number;
  postings: number;
  transactionsPerSecond: number;
  postingsPerSecond: number;
  failures: number;
}> {
  const deadline = Date.now() + seconds * 1000;
  let transactions = 0;
  let postings = 0;
  let failures = 0;
  const started = Date.now();
  const sys = systemContext(ctx.organizationId ?? '');
  const state = { rolling: true };
  const roller = (async () => {
    while (state.rolling) {
      await t.core.api.ledger.rollup({}, sys);
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  await Promise.all(
    Array.from({ length: WORKERS }, async (_, w) => {
      for (let i = 0; Date.now() < deadline; i++) {
        const spec = entries(w, i);
        try {
          await t.core.api.ledger.post(
            {
              book: spec.book,
              reference: ref(`b${w}`),
              effectiveDate: '2026-05-01',
              entries: spec.entries,
            },
            ctx,
          );
          transactions++;
          postings += spec.entries.length;
        } catch {
          failures++;
        }
      }
    }),
  );
  state.rolling = false;
  await roller;
  const elapsed = (Date.now() - started) / 1000;
  return {
    transactions,
    postings,
    transactionsPerSecond: Math.round(transactions / elapsed),
    postingsPerSecond: Math.round(postings / elapsed),
    failures,
  };
}

describe('ledger benchmarks', () => {
  it(`sustains at least 500 postings/s on one hot unbounded account (${SECONDS}s)`, async () => {
    const ctx = orgContext();
    const r = await throughput(ctx, SECONDS, (w, i) => ({
      book: 'gl',
      entries: [
        { account: `ar:customer:c${w}-${i % 50}`, asset: 'USD/2', amount: -100n },
        { account: 'cash:main', asset: 'USD/2', amount: 100n },
      ],
    }));
    results.hotUnbounded = r;
    const cash = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'cash:main', asset: 'USD/2' },
      ctx,
    );
    expect(cash.posted).toBe(BigInt(r.transactions) * 100n);
    await rollupAll(t, ctx, 60_000);
    const after = await t.core.api.ledger.getBalance(
      { book: 'gl', account: 'cash:main', asset: 'USD/2' },
      ctx,
    );
    expect(after.posted).toBe(cash.posted);
    expect(r.failures).toBe(0);
    if (ENFORCE) expect(r.postingsPerSecond).toBeGreaterThanOrEqual(500);
  });

  it('reports a hot bounded account', async () => {
    const ctx = orgContext();
    await t.core.api.ledger.post(
      {
        book: 'stock',
        reference: ref(),
        effectiveDate: '2026-05-01',
        entries: [
          { account: 'stock:supplier', asset: 'ITEM:hot/0', amount: -1_000_000_000n },
          { account: 'stock:location:l1:item:hot', asset: 'ITEM:hot/0', amount: 1_000_000_000n },
        ],
      },
      ctx,
    );
    results.hotBounded = await throughput(ctx, Math.min(SECONDS, 10), () => ({
      book: 'stock',
      entries: [
        { account: 'stock:location:l1:item:hot', asset: 'ITEM:hot/0', amount: -1n },
        { account: 'stock:consumed', asset: 'ITEM:hot/0', amount: 1n },
      ],
    }));
  });

  it('reports a hash-chained book', async () => {
    const ctx = orgContext();
    results.hashChained = await throughput(ctx, Math.min(SECONDS, 10), (w, i) => ({
      book: 'chained',
      entries: [
        { account: `a:c${w}-${i % 50}`, asset: 'USD/2', amount: -1n },
        { account: 'cash:main', asset: 'USD/2', amount: 1n },
      ],
    }));
    expect((await t.core.api.ledger.verifyChain({ book: 'chained' }, ctx)).ok).toBe(true);
  });

  it('returns a trial balance over 1M postings in under 2 s', async () => {
    const ctx = orgContext();
    const org = ctx.organizationId ?? '';
    const transactions = 500_000;
    const seedStart = Date.now();
    await t.db.execute(sql`
      INSERT INTO oc_ledger.ledger_transaction
             (id, organization_id, book, reference, effective_date, actor, call_id)
      SELECT gen_random_uuid(), ${org}, 'gl', 'seed-' || g,
             DATE '2025-01-01' + (g % 365), '{"type":"system","reason":"bench"}', gen_random_uuid()
        FROM generate_series(1, ${transactions}) AS g`);
    await t.db.execute(sql`
      INSERT INTO oc_ledger.posting
             (transaction_id, organization_id, book, account, asset, amount, effective_date, dimensions)
      SELECT t.id, t.organization_id, 'gl', x.account, 'USD/2', x.amount, t.effective_date,
             jsonb_build_object('project', 'p' || (n % 20))
        FROM (SELECT id, organization_id, effective_date,
                     row_number() OVER () AS n
                FROM oc_ledger.ledger_transaction WHERE organization_id = ${org}) t
       CROSS JOIN LATERAL (VALUES
         ('expense:a' || (t.n % 1000), (t.n % 997) + 1),
         ('bank:b' || (t.n % 10), -((t.n % 997) + 1))
       ) AS x(account, amount)`);
    results.trialBalanceSeedSeconds = (Date.now() - seedStart) / 1000;
    const rollStart = Date.now();
    await rollupAll(t, ctx, 600_000);
    results.trialBalanceRollupSeconds = (Date.now() - rollStart) / 1000;

    const timed = async (input: { groupDepth?: number; nonZero?: boolean } = {}) => {
      const s = performance.now();
      const rows = await t.core.api.ledger.balances({ book: 'gl', ...input }, ctx);
      return { ms: Math.round(performance.now() - s), rows };
    };
    await timed();
    const current = await timed();
    expect(current.rows.reduce((s, b) => s + b.posted, 0n)).toBe(0n);
    expect(current.rows).toHaveLength(1010);
    await timed({ groupDepth: 1, nonZero: true });
    const grouped = await timed({ groupDepth: 1, nonZero: true });
    expect(grouped.rows.reduce((s, b) => s + b.posted, 0n)).toBe(0n);
    expect(grouped.rows.map((b) => b.account)).toEqual(['bank', 'expense']);

    await t.db.execute(sql`
      INSERT INTO oc_ledger.posting
             (transaction_id, organization_id, book, account, asset, amount, effective_date)
      SELECT t.id, t.organization_id, 'gl', x.account, 'USD/2', x.amount, t.effective_date
        FROM (SELECT id, organization_id, effective_date FROM oc_ledger.ledger_transaction
               WHERE organization_id = ${org} LIMIT 5000) t
       CROSS JOIN LATERAL (VALUES ('expense:a1', 1), ('bank:b1', -1)) AS x(account, amount)`);
    const lagging = await timed();
    results.trialBalance = {
      postings: transactions * 2,
      msWithRollupCurrent: current.ms,
      msGrouped: grouped.ms,
      msWith10kLag: lagging.ms,
    };
    if (ENFORCE) {
      expect(current.ms).toBeLessThan(2000);
      expect(grouped.ms).toBeLessThan(2000);
    }
  });
});
