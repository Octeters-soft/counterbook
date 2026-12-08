// SPDX-License-Identifier: MIT
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newOrg, postJournal, rollup, setup } from './helpers.js';
import type { LineSpec, T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup({ poolSize: 20 });
});
afterAll(async () => {
  await t.close();
});

const DEBIT_NORMAL = new Set(['1100', '1110', '1500', '1510', '5100', '5200', '5300']);
const CODES = [...DEBIT_NORMAL, '2200', '2500', '3100', '4100', '4200'];
const DATES = ['2026-01-03', '2026-01-31', '2026-02-14', '2026-04-30', '2026-07-01', '2026-12-31'];
const PROJECTS = ['P1', 'P2'];

const lineArb = fc.record({
  code: fc.constantFrom(...CODES),
  amount: fc.bigInt({ min: -200_000n, max: 200_000n }).filter((n) => n !== 0n),
});

const journalArb = fc.record({
  date: fc.constantFrom(...DATES),
  project: fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }),
  lines: fc.array(lineArb, { minLength: 1, maxLength: 4 }),
  balancing: fc.constantFrom(...CODES),
});

interface Posted {
  readonly code: string;
  readonly amount: bigint;
  readonly date: string;
  readonly project: string | undefined;
}

function natural(code: string, signed: bigint): bigint {
  return DEBIT_NORMAL.has(code) ? signed : -signed;
}

function expected(model: readonly Posted[], code: string, asOf: string): bigint {
  return natural(
    code,
    model.filter((p) => p.code === code && p.date <= asOf).reduce((s, p) => s + p.amount, 0n),
  );
}

interface Row {
  code: string;
  isGroup: boolean;
  group: string | null;
  debit: bigint;
  credit: bigint;
  balance: bigint;
}

describe('report invariants (property-based)', () => {
  it('TB balances, BS balances with current-year earnings, P&L ties to the BS', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(journalArb, { minLength: 1, maxLength: 8 }),
        fc.constantFrom(...DATES),
        fc.boolean(),
        async (journals, asOf, rolled) => {
          const org = await newOrg(t);
          const api = t.core.api.accounting;
          await api.defineDimension({ key: 'project', label: 'Project' }, org.ctx);
          for (const code of PROJECTS) {
            await api.upsertDimensionValue({ key: 'project', code, label: code }, org.ctx);
          }
          const model: Posted[] = [];
          for (const j of journals) {
            const sum = j.lines.reduce((s, l) => s + l.amount, 0n);
            const all = sum === 0n ? j.lines : [...j.lines, { code: j.balancing, amount: -sum }];
            if (all.length < 2) continue;
            const specs: LineSpec[] = all.map((l) =>
              l.amount > 0n ? { code: l.code, dr: l.amount } : { code: l.code, cr: -l.amount },
            );
            await postJournal(t, org.ctx, {
              date: j.date,
              lines: specs,
              ...(j.project ? { dimensions: { project: j.project } } : {}),
            });
            model.push(
              ...all.map((l) => ({
                code: l.code,
                amount: l.amount,
                date: j.date,
                project: j.project,
              })),
            );
          }
          if (rolled) await rollup(t, org.ctx);

          const tb = await api.trialBalance({ asOf }, org.ctx);
          expect(tb.totals.debit).toBe(tb.totals.credit);
          for (const code of CODES) {
            const row = tb.rows.find((r) => r.code === code);
            expect(row?.balance ?? 0n).toBe(expected(model, code, asOf));
          }

          const sliced = await api.trialBalance({ asOf, groupBy: { key: 'project' } }, org.ctx);
          for (const group of [...PROJECTS, null]) {
            const leaves = (sliced.rows as Row[]).filter((r) => r.group === group && !r.isGroup);
            const debit = leaves.reduce((s, r) => s + r.debit, 0n);
            const credit = leaves.reduce((s, r) => s + r.credit, 0n);
            expect(debit).toBe(credit);
          }

          const bs = await api.balanceSheet({ asOf: [asOf] }, org.ctx);
          expect(bs.totals.assets).toEqual(bs.totals.liabilitiesAndEquity);
          const pl = await api.profitAndLoss(
            {
              periods: [
                { from: '2026-01-01', to: asOf },
                { from: '2026-01-01', to: '2026-01-31' },
                { from: '2026-02-01', to: asOf < '2026-02-01' ? '2026-02-01' : asOf },
              ],
            },
            org.ctx,
          );
          expect(bs.earnings.currentYear[0]).toBe(pl.totals.netProfit[0]);
          expect(bs.earnings.priorYears[0]).toBe(0n);
          pl.totals.netProfit.forEach((n, i) => {
            expect(n).toBe((pl.totals.income[i] ?? 0n) - (pl.totals.expense[i] ?? 0n));
          });
          if (asOf >= '2026-02-01') {
            expect(pl.totals.netProfit[0]).toBe(
              (pl.totals.netProfit[1] ?? 0n) + (pl.totals.netProfit[2] ?? 0n),
            );
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
