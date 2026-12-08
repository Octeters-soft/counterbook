// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rollup, setup } from './helpers.js';
import type { T } from './helpers.js';
import { canonical, golden, goldenDir } from './golden/harness.js';
import { reports, script } from './golden/two-projects/script.js';
import type { Scenario } from './golden/two-projects/script.js';

const expectedDir = goldenDir('two-projects');

let t: T;
let s: Scenario;
beforeAll(async () => {
  t = await setup();
  s = await script(t);
});
afterAll(async () => {
  await t.close();
});

type Report = Awaited<ReturnType<typeof reports>>;
interface Row {
  code: string;
  group?: string | null;
  balance?: bigint;
  debit?: bigint;
  credit?: bigint;
  amounts?: bigint[];
}

function rowsOf(report: unknown): Row[] {
  return (report as { rows: Row[] }).rows;
}

function balances(report: unknown, group?: string | null): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const r of rowsOf(report)) {
    if (group !== undefined && r.group !== group) continue;
    if (r.balance !== undefined && r.balance !== 0n) out[r.code] = r.balance;
  }
  return out;
}

describe('golden fixture: two projects', () => {
  let before: Report;

  it('matches the expected reports before rollup', async () => {
    before = await reports(t, s);
    for (const [name, report] of Object.entries(before)) {
      golden(expectedDir, name, canonical(report, s.acct));
    }
  });

  it('matches the hand-computed trial balance', () => {
    const tb = before['trial-balance'] as { totals: { debit: bigint; credit: bigint } };
    expect(tb.totals).toEqual({ debit: 1_575_000n, credit: 1_575_000n });
    const leaves = balances(tb);
    expect(leaves).toMatchObject({
      '1100': 1_100_000n,
      '1110': 50_000n,
      '1500': 300_000n,
      '1510': -5_000n,
      '2500': 250_000n,
      '3100': 1_000_000n,
      '4100': 320_000n,
      '5100': 80_000n,
      '5200': 40_000n,
      '5300': 5_000n,
      '1000': 1_445_000n,
    });
    const assets = rowsOf(tb).find((r) => r.code === '1000');
    expect(assets).toMatchObject({ debit: 1_450_000n, credit: 5_000n, balance: 1_445_000n });

    const feb = before['trial-balance-february'] as { totals: { debit: bigint; credit: bigint } };
    expect(feb.totals).toEqual({ debit: 370_000n, credit: 370_000n });
  });

  it('slices the trial balance by project with a remainder row', () => {
    const tb = before['trial-balance-by-project'];
    expect(balances(tb, 'P1')).toMatchObject({
      '1100': -90_000n,
      '1110': 200_000n,
      '4100': 200_000n,
      '5100': 50_000n,
      '5200': 40_000n,
    });
    expect(balances(tb, 'P2')).toMatchObject({
      '1100': 90_000n,
      '1510': -5_000n,
      '4100': 120_000n,
      '5100': 30_000n,
      '5300': 5_000n,
    });
    expect(balances(tb, null)).toMatchObject({
      '1100': 1_100_000n,
      '1110': -150_000n,
      '1500': 300_000n,
      '2500': 250_000n,
      '3100': 1_000_000n,
    });
    const filtered = balances(before['trial-balance-p2']);
    expect(filtered['1100']).toBe(90_000n);
    expect(filtered['4100']).toBe(120_000n);
  });

  it('matches the hand-computed P&L and balance sheet', () => {
    const pl = before['profit-and-loss'] as {
      totals: { income: bigint[]; expense: bigint[]; netProfit: bigint[] };
    };
    expect(pl.totals).toEqual({
      income: [200_000n, 120_000n],
      expense: [85_000n, 40_000n],
      netProfit: [115_000n, 80_000n],
    });
    const bs = before['balance-sheet'] as {
      earnings: { currentYear: bigint[]; priorYears: bigint[] };
      totals: {
        assets: bigint[];
        liabilities: bigint[];
        equity: bigint[];
        liabilitiesAndEquity: bigint[];
      };
    };
    expect(bs.earnings).toEqual({ currentYear: [115_000n, 195_000n], priorYears: [0n, 0n] });
    expect(bs.totals).toEqual({
      assets: [1_115_000n, 1_445_000n],
      liabilities: [0n, 250_000n],
      equity: [1_115_000n, 1_195_000n],
      liabilitiesAndEquity: [1_115_000n, 1_445_000n],
    });
  });

  it('matches the hand-computed general ledger for the bank', () => {
    const gl = before['general-ledger-bank'] as {
      sections: {
        opening: bigint;
        closing: bigint;
        debit: bigint;
        credit: bigint;
        lines: {
          debit: bigint;
          credit: bigint;
          balance: bigint;
          date: string;
          action: string | null;
        }[];
      }[];
    };
    const [bank] = gl.sections;
    expect(bank).toMatchObject({
      opening: 770_000n,
      closing: 1_100_000n,
      debit: 379_999n,
      credit: 49_999n,
    });
    expect(bank?.lines.map((l) => [l.date, l.debit - l.credit, l.balance])).toEqual([
      ['2026-02-10', 120_000n, 890_000n],
      ['2026-02-12', -40_000n, 850_000n],
      ['2026-02-15', 250_000n, 1_100_000n],
      ['2026-02-20', -9_999n, 1_090_001n],
      ['2026-02-21', 9_999n, 1_100_000n],
    ]);
    expect(bank?.lines.at(-1)?.action).toBe('reverse');
  });

  it('returns identical reports after the ledger rollup', async () => {
    await rollup(t, s.ctx);
    const after = await reports(t, s);
    expect(canonical(after, s.acct)).toEqual(canonical(before, s.acct));
  });
});
