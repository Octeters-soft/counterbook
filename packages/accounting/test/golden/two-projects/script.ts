// SPDX-License-Identifier: MIT
import type { CallContext } from '@counterbook/core';
import { lines, newOrg, postJournal } from '../../helpers.js';
import type { T } from '../../helpers.js';

export interface Scenario {
  readonly ctx: CallContext;
  readonly acct: Record<string, string>;
}

export async function script(t: T): Promise<Scenario> {
  const org = await newOrg(t);
  const { ctx } = org;
  const api = t.core.api.accounting;
  await api.defineDimension({ key: 'project', label: 'Project' }, ctx);
  await api.upsertDimensionValue({ key: 'project', code: 'P1', label: 'Tower' }, ctx);
  await api.upsertDimensionValue({ key: 'project', code: 'P2', label: 'Bridge' }, ctx);
  const p1 = { project: 'P1' };
  const p2 = { project: 'P2' };

  await postJournal(t, ctx, {
    date: '2026-01-02',
    description: 'Owner capital',
    lines: [
      { code: '1100', dr: 1_000_000n },
      { code: '3100', cr: 1_000_000n },
    ],
  });
  await postJournal(t, ctx, {
    date: '2026-01-05',
    description: 'Equipment bought',
    lines: [
      { code: '1500', dr: 300_000n },
      { code: '1100', cr: 300_000n },
    ],
  });
  await postJournal(t, ctx, {
    date: '2026-01-15',
    description: 'Cash sales, tower',
    dimensions: p1,
    lines: [
      { code: '1110', dr: 200_000n },
      { code: '4100', cr: 200_000n },
    ],
  });
  await postJournal(t, ctx, {
    date: '2026-01-20',
    description: 'January rent',
    lines: [
      { code: '5100', dr: 50_000n, dimensions: p1, memo: 'tower share' },
      { code: '5100', dr: 30_000n, dimensions: p2, memo: 'bridge share' },
      { code: '1100', cr: 50_000n, dimensions: p1 },
      { code: '1100', cr: 30_000n, dimensions: p2 },
    ],
  });
  await postJournal(t, ctx, {
    kind: 'contra',
    date: '2026-01-31',
    description: 'Cash deposited',
    lines: [
      { code: '1100', dr: 150_000n },
      { code: '1110', cr: 150_000n },
    ],
  });
  const jan = org.periods[0];
  if (!jan) throw new Error('no January period');
  await api.closePeriod({ periodId: jan.id, to: 'softClosed' }, ctx);
  await api.postAdjustment(
    {
      postingDate: '2026-01-31',
      currency: 'USD',
      description: 'January depreciation',
      dimensions: p2,
      lines: lines([
        { code: '5300', dr: 5_000n },
        { code: '1510', cr: 5_000n },
      ]),
    },
    ctx,
  );
  await postJournal(t, ctx, {
    date: '2026-02-10',
    description: 'Bridge milestone received',
    dimensions: p2,
    lines: [
      { code: '1100', dr: 120_000n },
      { code: '4100', cr: 120_000n },
    ],
  });
  await postJournal(t, ctx, {
    date: '2026-02-12',
    description: 'Tower salaries',
    dimensions: p1,
    lines: [
      { code: '5200', dr: 40_000n },
      { code: '1100', cr: 40_000n },
    ],
  });
  await postJournal(t, ctx, {
    date: '2026-02-15',
    description: 'Loan drawn',
    lines: [
      { code: '1100', dr: 250_000n },
      { code: '2500', cr: 250_000n },
    ],
  });
  const wrong = await postJournal(t, ctx, {
    date: '2026-02-20',
    description: 'Rent posted twice',
    dimensions: p1,
    lines: [
      { code: '5100', dr: 9_999n },
      { code: '1100', cr: 9_999n },
    ],
  });
  await api.reverseDocument(
    { documentType: 'accounting.journal', id: wrong.id, date: '2026-02-21' },
    ctx,
  );
  return { ctx, acct: org.acct };
}

export async function reports(t: T, s: Scenario): Promise<Record<string, unknown>> {
  const api = t.core.api.accounting;
  return {
    'trial-balance': await api.trialBalance({ asOf: '2026-02-28' }, s.ctx),
    'trial-balance-february': await api.trialBalance(
      { from: '2026-02-01', to: '2026-02-28' },
      s.ctx,
    ),
    'trial-balance-by-project': await api.trialBalance(
      { asOf: '2026-02-28', groupBy: { key: 'project' } },
      s.ctx,
    ),
    'trial-balance-p2': await api.trialBalance(
      { asOf: '2026-02-28', dimensions: { project: 'P2' } },
      s.ctx,
    ),
    'general-ledger-bank': await api.generalLedger(
      { accountIds: [s.acct['1100'] ?? ''], from: '2026-02-01', to: '2026-02-28' },
      s.ctx,
    ),
    'profit-and-loss': await api.profitAndLoss(
      {
        periods: [
          { from: '2026-01-01', to: '2026-01-31' },
          { from: '2026-02-01', to: '2026-02-28' },
        ],
      },
      s.ctx,
    ),
    'profit-and-loss-by-project': await api.profitAndLoss(
      { periods: [{ from: '2026-01-01', to: '2026-02-28' }], groupBy: { key: 'project' } },
      s.ctx,
    ),
    'balance-sheet': await api.balanceSheet({ asOf: ['2026-01-31', '2026-02-28'] }, s.ctx),
  };
}
