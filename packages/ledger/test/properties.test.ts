// SPDX-License-Identifier: MIT
import fc from 'fast-check';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallContext } from '@counterbook/core';
import type { TestCore } from '@counterbook/test-utils';
import { orgContext, ref, rollupAll, setup, systemContext } from './helpers.js';
import type { Plugins } from './helpers.js';

let t: TestCore<Plugins>;

beforeAll(async () => {
  t = await setup({ poolSize: 30 });
});
afterAll(async () => {
  await t.close();
});

const ACCOUNTS = ['a:one', 'a:two', 'a:three', 'b:four'];
const ASSETS = ['USD/2', 'ITEM:x/6'];
const PROJECTS = ['p1', 'p2'];
const DATES = ['2026-01-01', '2026-01-15', '2026-02-01', '2026-02-20', '2026-03-10'];

const entryArb = fc.record({
  account: fc.constantFrom(...ACCOUNTS),
  amount: fc.bigInt({ min: -1_000_000n, max: 1_000_000n }).filter((n) => n !== 0n),
  project: fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }),
});

const txArb = fc.record({
  asset: fc.constantFrom(...ASSETS),
  date: fc.constantFrom(...DATES),
  entries: fc.array(entryArb, { minLength: 1, maxLength: 4 }),
  balancingProject: fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }),
});

const stepArb = fc.oneof(
  { weight: 6, arbitrary: txArb.map((tx) => ({ kind: 'post' as const, tx })) },
  {
    weight: 1,
    arbitrary: fc.integer({ min: 1, max: 6 }).map((n) => ({ kind: 'rollup' as const, n })),
  },
  { weight: 1, arbitrary: fc.nat(20).map((i) => ({ kind: 'reverse' as const, i })) },
);

type Model = {
  account: string;
  asset: string;
  amount: bigint;
  date: string;
  project?: string | undefined;
}[];

function expectedFor(
  model: Model,
  account: string,
  asset: string,
  asOf?: string,
  project?: string,
) {
  return model
    .filter(
      (p) =>
        p.account === account &&
        p.asset === asset &&
        (asOf === undefined || p.date <= asOf) &&
        (project === undefined || p.project === project),
    )
    .reduce((s, p) => s + p.amount, 0n);
}

async function check(ctx: CallContext, model: Model) {
  for (const account of [...ACCOUNTS, 'z:balance']) {
    for (const asset of ASSETS) {
      for (const asOf of [undefined, '2026-01-31', '2026-02-20']) {
        const b = await t.core.api.ledger.getBalance(
          { book: 'gl', account, asset, ...(asOf ? { asOf } : {}) },
          ctx,
        );
        expect(b.posted).toBe(expectedFor(model, account, asset, asOf));
      }
      const byProject = await t.core.api.ledger.getBalance(
        { book: 'gl', account, asset, dimensions: { project: 'p1' } },
        ctx,
      );
      expect(byProject.posted).toBe(expectedFor(model, account, asset, undefined, 'p1'));
    }
  }
  for (const asset of ASSETS) {
    const all = await t.core.api.ledger.balances({ book: 'gl', asset }, ctx);
    expect(all.reduce((s, b) => s + b.posted, 0n)).toBe(0n);
    for (const asOf of [undefined, '2026-01-31']) {
      const flat = await t.core.api.ledger.balances(
        { book: 'gl', asset, ...(asOf ? { asOf } : {}) },
        ctx,
      );
      const summed = new Map<string, bigint>();
      for (const b of flat) {
        const head = b.account.split(':')[0] ?? '';
        summed.set(head, (summed.get(head) ?? 0n) + b.posted);
      }
      const grouped = await t.core.api.ledger.balances(
        { book: 'gl', asset, groupDepth: 1, ...(asOf ? { asOf } : {}) },
        ctx,
      );
      expect(grouped.map((b) => [b.account, b.posted])).toEqual([...summed.entries()]);
      const nonZero = await t.core.api.ledger.balances(
        { book: 'gl', asset, groupDepth: 1, nonZero: true, ...(asOf ? { asOf } : {}) },
        ctx,
      );
      expect(nonZero.map((b) => [b.account, b.posted])).toEqual(
        [...summed.entries()].filter(([, v]) => v !== 0n),
      );
    }
  }
}

describe('ledger invariants (property-based)', () => {
  it('balance = sum of postings, at any date and dimension, whatever the rollup state', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 25 }), async (steps) => {
        const ctx = orgContext();
        const sys = systemContext(ctx.organizationId ?? '');
        const model: Model = [];
        const posted: { id: string; entries: Model }[] = [];
        for (const step of steps) {
          if (step.kind === 'post') {
            const { tx } = step;
            const sum = tx.entries.reduce((s, e) => s + e.amount, 0n);
            const entries = tx.entries.map((e) => ({
              account: e.account,
              asset: tx.asset,
              amount: e.amount,
              ...(e.project ? { dimensions: { project: e.project } } : {}),
            }));
            const all =
              sum === 0n
                ? entries
                : [
                    ...entries,
                    {
                      account: 'z:balance',
                      asset: tx.asset,
                      amount: -sum,
                      ...(tx.balancingProject
                        ? { dimensions: { project: tx.balancingProject } }
                        : {}),
                    },
                  ];
            if (all.length < 2) continue;
            const res = await t.core.api.ledger.post(
              { book: 'gl', reference: ref('p'), effectiveDate: tx.date, entries: all },
              ctx,
            );
            const rows = all.map((e) => ({
              account: e.account,
              asset: e.asset,
              amount: e.amount,
              date: tx.date,
              project: e.dimensions?.project,
            }));
            model.push(...rows);
            posted.push({ id: res.id, entries: rows });
          } else if (step.kind === 'rollup') {
            await t.core.api.ledger.rollup({ batchSize: step.n }, sys);
          } else {
            const target = posted[step.i % Math.max(posted.length, 1)];
            if (!target) continue;
            const result = await t.core.api.ledger
              .reverse(
                { transactionId: target.id, reference: ref('r'), effectiveDate: '2026-03-10' },
                ctx,
              )
              .catch((err: unknown) => err);
            if (result instanceof Error) {
              expect(result).toMatchObject({ code: 'LEDGER_ALREADY_REVERSED' });
            } else {
              model.push(
                ...target.entries.map((e) => ({ ...e, amount: -e.amount, date: '2026-03-10' })),
              );
            }
          }
        }
        await check(ctx, model);
        await rollupAll(t, ctx);
        await check(ctx, model);
      }),
      { numRuns: 12 },
    );
  });

  it('never stores an unbalanced transaction', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(entryArb, { minLength: 2, maxLength: 5 }), async (entries) => {
        const ctx = orgContext();
        const input = entries.map((e) => ({
          account: e.account,
          asset: 'USD/2',
          amount: e.amount,
        }));
        const sum = input.reduce((s, e) => s + e.amount, 0n);
        const result = await t.core.api.ledger
          .post({ book: 'gl', reference: ref(), effectiveDate: '2026-01-01', entries: input }, ctx)
          .then(
            () => 'ok',
            (err: unknown) => (err as { code?: string }).code,
          );
        expect(result).toBe(sum === 0n ? 'ok' : 'LEDGER_UNBALANCED');
        const rows = await t.db.execute(
          sql`SELECT coalesce(sum(amount), 0)::text AS s FROM cb_ledger.posting
               WHERE organization_id = ${ctx.organizationId}`,
        );
        expect((rows.rows[0] as { s: string }).s).toBe('0');
      }),
      { numRuns: 40 },
    );
  });
});

describe('concurrency', () => {
  it('parallel writers never corrupt balances', async () => {
    const ctx = orgContext();
    const workers = 20;
    const perWorker = 15;
    const accounts = ['c:a', 'c:b', 'c:c', 'cash:main'];
    const expected = new Map<string, bigint>();
    const jobs = Array.from({ length: workers }, (_, w) =>
      (async () => {
        for (let i = 0; i < perWorker; i++) {
          const from = accounts[(w + i) % accounts.length] ?? 'c:a';
          const to = 'cash:main' === from ? 'c:a' : 'cash:main';
          const amount = BigInt(1 + ((w * 31 + i * 7) % 97));
          await t.core.api.ledger.post(
            {
              book: 'gl',
              reference: ref(`w${w}`),
              effectiveDate: '2026-04-01',
              entries: [
                { account: from, asset: 'USD/2', amount: -amount },
                { account: to, asset: 'USD/2', amount },
              ],
            },
            ctx,
          );
          expected.set(from, (expected.get(from) ?? 0n) - amount);
          expected.set(to, (expected.get(to) ?? 0n) + amount);
        }
      })(),
    );
    const rolling = (async () => {
      const sys = systemContext(ctx.organizationId ?? '');
      for (let i = 0; i < 10; i++) {
        await t.core.api.ledger.rollup({ batchSize: 20 }, sys);
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    await Promise.all([...jobs, rolling]);
    const check = async () => {
      for (const account of accounts) {
        const b = await t.core.api.ledger.getBalance({ book: 'gl', account, asset: 'USD/2' }, ctx);
        expect(b.posted).toBe(expected.get(account) ?? 0n);
      }
    };
    await check();
    await rollupAll(t, ctx);
    await check();
  });
});
