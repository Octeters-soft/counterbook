// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accounting,
  coaTemplatesPoint,
  dimensionsPoint,
  type ChartOfAccountsTemplate,
} from '@counterbook/accounting';
import { auditSinkPoint, contribute, definePlugin, uuidv7 } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import { createTestCore, testAuthorizer, testCallContext, testUser } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { actualSourcesPoint, budget, submissionChecksPoint } from '../src/index.js';

const gate = { holdBudget: false };
const audits: { organizationId: string; action: string; data?: unknown }[] = [];

const template: ChartOfAccountsTemplate = {
  id: 'budget-test',
  label: 'Budget test chart',
  accounts: [
    { key: 'assets', code: '1000', name: 'Assets', type: 'asset', isGroup: true },
    {
      key: 'bank',
      code: '1010',
      name: 'Bank',
      type: 'asset',
      subtype: 'bank',
      parentKey: 'assets',
    },
    {
      key: 'receivable',
      code: '1200',
      name: 'Receivable',
      type: 'asset',
      subtype: 'receivable',
      parentKey: 'assets',
    },
    {
      key: 'stock',
      code: '1300',
      name: 'Stock',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'fixed',
      code: '1500',
      name: 'Equipment',
      type: 'asset',
      subtype: 'fixedAsset',
      parentKey: 'assets',
    },
    { key: 'equity', code: '3000', name: 'Equity', type: 'equity', isGroup: true },
    {
      key: 're',
      code: '3200',
      name: 'Retained earnings',
      type: 'equity',
      subtype: 'retainedEarnings',
      parentKey: 'equity',
    },
    { key: 'income', code: '4000', name: 'Income', type: 'income', isGroup: true },
    {
      key: 'sales',
      code: '4100',
      name: 'Sales',
      type: 'income',
      subtype: 'income',
      parentKey: 'income',
    },
    { key: 'expenses', code: '5000', name: 'Expenses', type: 'expense', isGroup: true },
    {
      key: 'rent',
      code: '5300',
      name: 'Rent',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'materials',
      code: '5400',
      name: 'Materials',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
  ],
  mappings: { retainedEarnings: 're' },
};

const plugins = [
  ledger({ autoRollup: false }),
  party(),
  accounting(),
  budget(),
  definePlugin({
    id: 'budget-test',
    version: '0.0.0',
    dependsOn: { budget: '*', accounting: '*' },
    contributes: [
      contribute(coaTemplatesPoint, template),
      contribute(dimensionsPoint, {
        key: 'project',
        label: 'Project',
        validate: (_ctx, values) => Promise.resolve(values.filter((v) => v !== 'p1' && v !== 'p2')),
        list: () =>
          Promise.resolve([
            { value: 'p1', label: 'p1' },
            { value: 'p2', label: 'p2' },
          ]),
      }),
      contribute(dimensionsPoint, {
        key: 'dept',
        label: 'Department',
        validate: (_ctx, values) => Promise.resolve(values.filter((v) => v !== 'd1')),
        list: () => Promise.resolve([{ value: 'd1', label: 'd1' }]),
      }),
      contribute(submissionChecksPoint, {
        id: 'budget-test.hold',
        documentTypes: ['budget.budget', 'budget.revision'],
        check: () =>
          Promise.resolve(
            gate.holdBudget
              ? { decision: 'hold' as const, reason: 'review' }
              : { decision: 'proceed' as const },
          ),
      }),
      contribute(actualSourcesPoint, { sourceType: 'payroll', mode: 'ignore' }),
    ],
  }),
  definePlugin({
    id: 'budget-test-audit',
    version: '0.0.0',
    contributes: [
      contribute(auditSinkPoint, {
        record: (record, ctx) => {
          audits.push({
            organizationId: ctx.organizationId,
            action: record.action,
            data: record.data,
          });
          return Promise.resolve();
        },
      }),
    ],
  }),
  testAuthorizer((permission, actor) => {
    const user = actor.type === 'user' ? actor.userId : '';
    if (permission === 'budget.override') return user.startsWith('manager');
    // A clerk holds budget.write but not budget.approve.
    if (permission === 'budget.approve') return !user.startsWith('clerk');
    return true;
  }),
] as const;

let t: TestCore<typeof plugins>;
beforeAll(async () => {
  t = await createTestCore({ plugins, poolSize: 10 });
});
afterAll(async () => {
  await t.close();
});

const stop = { requisition: 'stop', order: 'stop', actual: 'stop' } as const;
const DATE = '2026-06-15';

interface Org {
  ctx: CallContext;
  manager: CallContext;
  clerk: CallContext;
  acct: Record<string, string>;
}

async function newOrg(): Promise<Org> {
  const ctx = testCallContext();
  const api = t.core.api;
  await api.accounting.setup(
    {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    },
    ctx,
  );
  await api.accounting.createFiscalYear(
    { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
    ctx,
  );
  const applied = await api.accounting.applyCoaTemplate({ templateId: 'budget-test' }, ctx);
  const acct: Record<string, string> = {};
  for (const a of applied.accounts) acct[a.code] = a.id;
  const manager = testCallContext({
    organizationId: ctx.organizationId ?? '',
    actor: testUser('manager-budget'),
  });
  const clerk = testCallContext({
    organizationId: ctx.organizationId ?? '',
    actor: testUser('clerk-budget'),
  });
  return { ctx, manager, clerk, acct };
}

function lineOf<T extends { accountId: string }>(
  report: { lines?: T[] | undefined },
  accountId?: string,
): T {
  const line = accountId ? report.lines?.find((l) => l.accountId === accountId) : report.lines?.[0];
  if (!line) throw new Error('missing budget line');
  return line;
}

async function eventCount(organizationId: string, type: string): Promise<number> {
  const rows = await t.db.execute(
    sql`SELECT count(*)::int AS n FROM cb_core.event_log
        WHERE organization_id = ${organizationId} AND type = ${type}`,
  );
  return (rows.rows[0] as { n: number }).n;
}

describe('budgets', () => {
  it('rejects overlapping, stock, bank and party lines, and lets a group cover its child', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const base = {
      name: 'Ops',
      from: '2026-01-01',
      to: '2026-12-31',
      policy: stop,
    };
    await expect(
      api.budget.createBudget(
        {
          ...base,
          code: 'overlap',
          lines: [
            { accountId: org.acct['5000'] ?? '', amount: 100n },
            { accountId: org.acct['5400'] ?? '', amount: 100n },
          ],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_LINE_OVERLAP' });
    for (const code of ['1010', '1300', '1200']) {
      await expect(
        api.budget.createBudget(
          { ...base, code, lines: [{ accountId: org.acct[code] ?? '', amount: 100n }] },
          org.ctx,
        ),
      ).rejects.toMatchObject({ code: 'BUDGET_ACCOUNT_NOT_ALLOWED' });
    }
    const created = await api.budget.createBudget(
      { ...base, code: 'group', lines: [{ accountId: org.acct['5000'] ?? '', amount: 100_000n }] },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: created.id }, org.ctx);
    expect(approved.number).toMatch(/^BDG-FY26-/);
    await api.accounting.postJournal(
      {
        reference: 'group-spend',
        postingDate: DATE,
        source: { type: 'manual', id: 'group-spend' },
        lines: [
          { account: { code: '5400' }, amount: 4_000n },
          { account: { code: '1010' }, amount: -4_000n },
        ],
      },
      org.ctx,
    );
    const report = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(report).consumed).toBe('4000');
  });

  it('counts one spend against every budget it matches, and ignores a managed source', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const open = (code: string, keys: string[], dimensions: Record<string, string>) =>
      api.budget
        .createBudget(
          {
            code,
            name: code,
            from: '2026-01-01',
            to: '2026-12-31',
            dimensionKeys: keys,
            policy: stop,
            lines: [{ accountId: org.acct['5400'] ?? '', amount: 100_000n, dimensions }],
          },
          org.ctx,
        )
        .then((draft) => api.budget.submitBudget({ id: draft.id }, org.ctx));
    const project = await open('project', ['project'], { project: 'p1' });
    const dept = await open('dept', ['dept'], { dept: 'd1' });
    const other = await open('other', ['project'], { project: 'p2' });
    await api.accounting.postJournal(
      {
        reference: 'both',
        postingDate: DATE,
        source: { type: 'manual', id: 'both' },
        lines: [
          {
            account: { code: '5400' },
            amount: 10_000n,
            dimensions: { project: 'p1', dept: 'd1' },
          },
          { account: { code: '1010' }, amount: -10_000n },
        ],
      },
      org.ctx,
    );
    const projectReport = await api.budget.budgetReport({ budgetId: project.id }, org.ctx);
    const deptReport = await api.budget.budgetReport({ budgetId: dept.id }, org.ctx);
    const otherReport = await api.budget.budgetReport({ budgetId: other.id }, org.ctx);
    expect(lineOf(projectReport).consumed).toBe('10000');
    expect(lineOf(deptReport).consumed).toBe('10000');
    expect(lineOf(otherReport).consumed).toBe('0');

    await api.accounting.postJournal(
      {
        reference: 'payroll',
        postingDate: DATE,
        source: { type: 'payroll', id: 'payroll' },
        lines: [
          { account: { code: '5400' }, amount: 7_000n, dimensions: { project: 'p1', dept: 'd1' } },
          { account: { code: '1010' }, amount: -7_000n },
        ],
      },
      org.ctx,
    );
    const after = await api.budget.budgetReport({ budgetId: project.id }, org.ctx);
    expect(lineOf(after).consumed).toBe('10000');
  });

  it('checks without holding, stops, warns and ignores', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'policy',
        name: 'Policy',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: { requisition: 'stop', order: 'warn', actual: 'ignore' },
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 1_000n }],
      },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
    await api.budget.check(
      { date: DATE, stage: 'requisition', accountId: org.acct['5400'] ?? '', amount: 10n },
      org.ctx,
    );
    const quiet = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(quiet).committed).toBe('0');
    await expect(
      api.budget.check(
        { date: DATE, stage: 'requisition', accountId: org.acct['5400'] ?? '', amount: 5_000n },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    const orgId = org.ctx.organizationId ?? '';
    const before = await eventCount(orgId, 'budget.budget.exceeded');
    const held = await api.budget.commit(
      {
        date: DATE,
        source: { type: 'order', id: 'po-warn' },
        accountId: org.acct['5400'] ?? '',
        amount: 5_000n,
      },
      org.ctx,
    );
    expect(held.holds).toHaveLength(1);
    expect(await eventCount(orgId, 'budget.budget.exceeded')).toBe(before + 1);
    await api.budget.consume(
      {
        date: DATE,
        source: { type: 'bill', id: 'bill-ignore' },
        accountId: org.acct['5400'] ?? '',
        amount: 9_000n,
      },
      org.ctx,
    );
    const report = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(report).consumed).toBe('9000');
    expect(await eventCount(orgId, 'budget.budget.exceeded')).toBe(before + 1);
  });

  it('rolls a general-ledger journal back when the actual policy is stop', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'gl-stop',
        name: 'GL stop',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 1_000n }],
      },
      org.ctx,
    );
    await api.budget.submitBudget({ id: draft.id }, org.ctx);
    await expect(
      api.accounting.postJournal(
        {
          reference: 'too-much',
          postingDate: DATE,
          source: { type: 'manual', id: 'too-much' },
          lines: [
            { account: { code: '5400' }, amount: 5_000n },
            { account: { code: '1010' }, amount: -5_000n },
          ],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    const balance = await api.ledger.getBalance(
      { book: 'gl', account: `acct:${org.acct['5400'] ?? ''}`, asset: 'USD/2' },
      org.ctx,
    );
    expect(balance.posted).toBe(0n);
  });

  it('counts an expense debit and an income credit, and skips stock', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const open = (code: string, account: string) =>
      api.budget
        .createBudget(
          {
            code,
            name: code,
            from: '2026-01-01',
            to: '2026-12-31',
            policy: stop,
            lines: [{ accountId: org.acct[account] ?? '', amount: 100_000n }],
          },
          org.ctx,
        )
        .then((draft) => api.budget.submitBudget({ id: draft.id }, org.ctx));
    const expense = await open('expense', '5400');
    const income = await open('income', '4100');
    const asset = await open('asset', '1500');
    await api.accounting.postJournal(
      {
        reference: 'buy-stock',
        postingDate: DATE,
        source: { type: 'manual', id: 'buy-stock' },
        lines: [
          { account: { code: '1300' }, amount: 8_000n },
          { account: { code: '1010' }, amount: -8_000n },
        ],
      },
      org.ctx,
    );
    await api.accounting.postJournal(
      {
        reference: 'use-materials',
        postingDate: DATE,
        source: { type: 'manual', id: 'use-materials' },
        lines: [
          { account: { code: '5400' }, amount: 2_500n },
          { account: { code: '1010' }, amount: -2_500n },
        ],
      },
      org.ctx,
    );
    await api.accounting.postJournal(
      {
        reference: 'sale',
        postingDate: DATE,
        source: { type: 'manual', id: 'sale' },
        lines: [
          { account: { code: '1010' }, amount: 4_000n },
          { account: { code: '4100' }, amount: -4_000n },
        ],
      },
      org.ctx,
    );
    await api.accounting.postJournal(
      {
        reference: 'equipment',
        postingDate: DATE,
        source: { type: 'manual', id: 'equipment' },
        lines: [
          { account: { code: '1500' }, amount: 9_000n },
          { account: { code: '1010' }, amount: -9_000n },
        ],
      },
      org.ctx,
    );
    expect(lineOf(await api.budget.budgetReport({ budgetId: expense.id }, org.ctx)).consumed).toBe(
      '2500',
    );
    expect(lineOf(await api.budget.budgetReport({ budgetId: income.id }, org.ctx)).consumed).toBe(
      '4000',
    );
    expect(lineOf(await api.budget.budgetReport({ budgetId: asset.id }, org.ctx)).consumed).toBe(
      '9000',
    );
  });

  it('lowers a hold to what is kept, and takes no more than it holds', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const accountId = org.acct['5400'] ?? '';
    const draft = await api.budget.createBudget(
      {
        code: 'kept',
        name: 'Kept',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        lines: [{ accountId, amount: 100_000n }],
      },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
    const report = async () =>
      lineOf(await api.budget.budgetReport({ budgetId: approved.id }, org.ctx));
    const order = { sourceId: 'po-1', revision: 1 };
    await api.budget.commit(
      { date: DATE, source: { type: 'order', id: 'po-1' }, accountId, amount: 50_000n },
      org.ctx,
    );

    // The hold never grows.
    await api.budget.releaseCommitment({ ...order, keep: 60_000n }, org.ctx);
    expect((await report()).committed).toBe('50000');
    await api.budget.releaseCommitment({ ...order, keep: 30_000n }, org.ctx);
    expect(await report()).toMatchObject({ committed: '30000', available: '70000' });

    const consume = {
      date: DATE,
      source: { type: 'bill', id: 'bill-1' },
      accountId,
      amount: 45_000n,
      commitment: { ...order, orderAmount: 45_000n },
    };
    await api.budget.consume(consume, org.ctx);
    await api.budget.consume(consume, org.ctx);
    expect(await report()).toMatchObject({ committed: '0', consumed: '45000' });

    // A spent hold gives nothing more, so the next consumption is all actual.
    await api.budget.consume(
      { ...consume, source: { type: 'bill', id: 'bill-2' }, amount: 5_000n },
      org.ctx,
    );
    expect(await report()).toMatchObject({ committed: '0', consumed: '50000' });
  });

  it('reverses a consumption once, and holds nothing again on a closed budget', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const accountId = org.acct['5400'] ?? '';
    const draft = await api.budget.createBudget(
      {
        code: 'undone',
        name: 'Undone',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        lines: [{ accountId, amount: 100_000n }],
      },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
    const report = async () =>
      lineOf(await api.budget.budgetReport({ budgetId: approved.id }, org.ctx));
    const order = { sourceId: 'po-1', revision: 1 };
    await api.budget.commit(
      { date: DATE, source: { type: 'order', id: 'po-1' }, accountId, amount: 30_000n },
      org.ctx,
    );
    const source = { type: 'bill', id: 'bill-1' };
    await api.budget.consume(
      {
        date: DATE,
        source,
        accountId,
        amount: 33_000n,
        commitment: { ...order, orderAmount: 30_000n },
      },
      org.ctx,
    );
    expect(await report()).toMatchObject({ committed: '0', consumed: '33000' });
    for (let i = 0; i < 2; i++) {
      await api.budget.reverseConsumption({ date: DATE, source, commitment: order }, org.ctx);
    }
    expect(await report()).toMatchObject({ committed: '30000', consumed: '0' });

    await api.budget.releaseCommitment(order, org.ctx);
    const other = { type: 'bill', id: 'bill-2' };
    await api.budget.consume({ date: DATE, source: other, accountId, amount: 700n }, org.ctx);
    await api.budget.closeBudget({ id: approved.id }, org.ctx);
    await api.budget.reverseConsumption({ date: DATE, source: other }, org.ctx);
    expect(await report()).toMatchObject({ committed: '0', consumed: '0' });
  });

  it('commits, consumes the worked example, and replays the same consumption', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'worked',
        name: 'Worked',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 100_000n }],
      },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
    await api.budget.commit(
      {
        date: DATE,
        source: { type: 'order', id: 'po-1' },
        accountId: org.acct['5400'] ?? '',
        amount: 50_000n,
      },
      org.ctx,
    );
    const consume = {
      date: DATE,
      source: { type: 'bill', id: 'bill-1' },
      accountId: org.acct['5400'] ?? '',
      amount: 33_000n,
      commitment: { sourceId: 'po-1', revision: 1, orderAmount: 30_000n },
    };
    await api.budget.consume(consume, org.ctx);
    await api.budget.consume(consume, org.ctx);
    const report = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(report)).toMatchObject({
      amount: '100000',
      consumed: '33000',
      committed: '20000',
      available: '47000',
    });
    await expect(
      api.budget.consume({ ...consume, amount: 34_000n }, org.ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      api.budget.closeBudget({ id: approved.id, rowVersion: approved.rowVersion }, org.ctx),
    ).rejects.toMatchObject({ code: 'BUDGET_INVALID_TRANSITION' });
    await api.budget.releaseCommitment({ sourceId: 'po-1', revision: 1 }, org.ctx);
    const released = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(released).committed).toBe('0');
    expect(lineOf(released).available).toBe('67000');
    const closed = await api.budget.closeBudget(
      { id: approved.id, rowVersion: approved.rowVersion },
      org.ctx,
    );
    expect(closed.status).toBe('closed');
  });

  it('refuses a cut below what is spoken for unless a manager overrides it', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'revise',
        name: 'Revise',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: { requisition: 'ignore', order: 'ignore', actual: 'ignore' },
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 10_000n }],
      },
      org.ctx,
    );
    const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
    await api.budget.consume(
      {
        date: DATE,
        source: { type: 'use', id: 'use-1' },
        accountId: org.acct['5400'] ?? '',
        amount: 4_000n,
      },
      org.ctx,
    );
    const cut = {
      id: approved.id,
      rowVersion: approved.rowVersion,
      lines: [{ accountId: org.acct['5400'] ?? '', amount: 3_000n }],
    };
    await expect(api.budget.reviseBudget(cut, org.ctx)).rejects.toMatchObject({
      code: 'BUDGET_REVISION_BELOW_USED',
    });
    await expect(
      api.budget.reviseBudget({ ...cut, override: true }, org.ctx),
    ).rejects.toMatchObject({ code: 'BUDGET_REVISION_BELOW_USED' });
    const revised = await api.budget.reviseBudget({ ...cut, override: true }, org.manager);
    expect(revised.version).toBe(2);
    const report = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
    expect(lineOf(report)).toMatchObject({ amount: '3000', consumed: '4000' });
  });

  it('replays a create, holds a submit, and refuses a direct write to the book', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const id = uuidv7();
    const body = {
      id,
      code: 'replay',
      name: 'Replay',
      from: '2026-01-01',
      to: '2026-12-31',
      policy: stop,
      lines: [{ accountId: org.acct['5400'] ?? '', amount: 100n }],
    };
    const first = await api.budget.createBudget(body, org.ctx);
    const again = await api.budget.createBudget(body, org.ctx);
    expect(again.id).toBe(first.id);
    await expect(
      api.budget.createBudget({ ...body, name: 'Other' }, org.ctx),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    gate.holdBudget = true;
    try {
      const held = await api.budget.submitBudget({ id: first.id }, org.ctx);
      expect(held).toMatchObject({ status: 'submitted', holdReason: 'review', version: 0 });
    } finally {
      gate.holdBudget = false;
    }
    const approved = await api.budget.resumeBudget({ id: first.id, decision: 'approved' }, org.ctx);
    expect(approved).toMatchObject({ status: 'approved', version: 1 });
    await expect(
      api.ledger.post(
        {
          book: 'budget',
          reference: 'sneak',
          effectiveDate: DATE,
          entries: [
            { account: 'budget:source:sneak', asset: 'USD/2', amount: -1n },
            { account: 'budget:line:sneak', asset: 'USD/2', amount: 1n },
          ],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_BOOK_PROTECTED' });
  });

  it('fires a threshold monitor when available falls to the line', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'watch',
        name: 'Watch',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        thresholds: [80, 100],
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 100_000n }],
      },
      org.ctx,
    );
    await api.budget.submitBudget({ id: draft.id }, org.ctx);
    await api.budget.consume(
      {
        date: DATE,
        source: { type: 'use', id: 'watch-1' },
        accountId: org.acct['5400'] ?? '',
        amount: 80_000n,
      },
      org.ctx,
    );
    await api.ledger.rollup({}, org.ctx);
    const orgId = org.ctx.organizationId ?? '';
    expect(await eventCount(orgId, 'budget.threshold.crossed')).toBe(1);
    expect(await eventCount(orgId, 'ledger.balance.thresholdCrossed')).toBe(1);
    await api.ledger.rollup({}, org.ctx);
    expect(await eventCount(orgId, 'budget.threshold.crossed')).toBe(1);
  });

  it('keeps approved amount equal to the line plus what was used', async () => {
    const org = await newOrg();
    const api = t.core.api;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 20_000 }), { minLength: 1, maxLength: 4 }),
        async (amounts) => {
          const draft = await api.budget.createBudget(
            {
              code: `fc-${uuidv7()}`,
              name: 'Property',
              from: '2026-01-01',
              to: '2026-12-31',
              policy: { requisition: 'ignore', order: 'ignore', actual: 'ignore' },
              lines: [{ accountId: org.acct['5400'] ?? '', amount: 1_000_000n }],
            },
            org.ctx,
          );
          const approved = await api.budget.submitBudget({ id: draft.id }, org.ctx);
          for (const [i, amount] of amounts.entries()) {
            await api.budget.consume(
              {
                date: DATE,
                source: { type: 'fc', id: `${approved.id}-${String(i)}` },
                accountId: org.acct['5400'] ?? '',
                amount: BigInt(amount),
              },
              org.ctx,
            );
          }
          const report = await api.budget.budgetReport({ budgetId: approved.id }, org.ctx);
          expect(lineOf(report).amount).toBe('1000000');
        },
      ),
      { numRuns: 8 },
    );
  });

  it('lets only one of two full commitments through', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const draft = await api.budget.createBudget(
      {
        code: 'race',
        name: 'Race',
        from: '2026-01-01',
        to: '2026-12-31',
        policy: stop,
        lines: [{ accountId: org.acct['5400'] ?? '', amount: 10_000n }],
      },
      org.ctx,
    );
    await api.budget.submitBudget({ id: draft.id }, org.ctx);
    const commit = (id: string) =>
      api.budget.commit(
        {
          date: DATE,
          source: { type: 'order', id },
          accountId: org.acct['5400'] ?? '',
          amount: 10_000n,
        },
        org.ctx,
      );
    const results = await Promise.allSettled([commit('race-a'), commit('race-b')]);
    const codes = results.map((r) => {
      if (r.status === 'fulfilled') return 'ok';
      const reason = r.reason as { code?: string };
      return reason.code;
    });
    expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
    expect(codes.filter((c) => c === 'BUDGET_EXCEEDED')).toHaveLength(1);
  });

  describe('setBudgetPolicy', () => {
    async function approved(org: Org, policy: typeof stop | Record<string, string>) {
      const api = t.core.api;
      const draft = await api.budget.createBudget(
        {
          code: `policy-${uuidv7().slice(-6)}`,
          name: 'Policy change',
          from: '2026-01-01',
          to: '2026-12-31',
          policy: policy as typeof stop,
          thresholds: [80, 100],
          lines: [{ accountId: org.acct['5400'] ?? '', amount: 1_000n }],
        },
        org.ctx,
      );
      return api.budget.submitBudget({ id: draft.id }, org.ctx);
    }

    const over = (org: Org, id: string) => ({
      date: DATE,
      source: { type: 'order', id },
      accountId: org.acct['5400'] ?? '',
      amount: 5_000n,
    });

    it('moves warn to stop from the next commit and leaves commitments and thresholds alone', async () => {
      const org = await newOrg();
      const api = t.core.api;
      const budget = await approved(org, { requisition: 'warn', order: 'warn', actual: 'warn' });
      await api.budget.commit(over(org, 'po-1'), org.ctx);
      const before = lineOf(await api.budget.budgetReport({ budgetId: budget.id }, org.ctx));

      const changed = await api.budget.setBudgetPolicy(
        {
          id: budget.id,
          rowVersion: budget.rowVersion,
          policy: { requisition: 'warn', order: 'stop', actual: 'warn' },
        },
        org.clerk,
      );
      expect(changed.policy).toEqual({ requisition: 'warn', order: 'stop', actual: 'warn' });
      expect(changed.rowVersion).toBe(budget.rowVersion + 1);
      expect(changed.thresholds).toEqual([80, 100]);
      expect(changed.version).toBe(budget.version);
      await expect(api.budget.commit(over(org, 'po-2'), org.ctx)).rejects.toMatchObject({
        code: 'BUDGET_EXCEEDED',
      });
      const after = lineOf(await api.budget.budgetReport({ budgetId: budget.id }, org.ctx));
      expect(after).toMatchObject({ committed: before.committed, amount: before.amount });
      const entries = audits.filter(
        (a) => a.organizationId === org.ctx.organizationId && a.action === 'budget.policy',
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]?.data).toMatchObject({
        from: { order: 'warn' },
        to: { order: 'stop' },
      });
    });

    it('lets only a holder of budget.approve lower a control', async () => {
      const org = await newOrg();
      const api = t.core.api;
      const budget = await approved(org, stop);
      const weaker = {
        id: budget.id,
        rowVersion: budget.rowVersion,
        policy: { requisition: 'stop', order: 'warn', actual: 'stop' },
      } as const;
      await expect(api.budget.setBudgetPolicy(weaker, org.clerk)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect((await api.budget.getBudget({ id: budget.id }, org.ctx)).policy).toEqual(stop);
      const done = await api.budget.setBudgetPolicy(weaker, org.ctx);
      expect(done.policy.order).toBe('warn');
    });

    it('refuses a draft, a closed budget and a budget held for revision', async () => {
      const org = await newOrg();
      const api = t.core.api;
      const policy = { requisition: 'warn', order: 'stop', actual: 'warn' } as const;
      const draft = await api.budget.createBudget(
        {
          code: `d-${uuidv7().slice(-6)}`,
          name: 'Draft',
          from: '2026-01-01',
          to: '2026-12-31',
          policy: stop,
          lines: [{ accountId: org.acct['5400'] ?? '', amount: 1_000n }],
        },
        org.ctx,
      );
      await expect(
        api.budget.setBudgetPolicy({ id: draft.id, rowVersion: draft.rowVersion, policy }, org.ctx),
      ).rejects.toMatchObject({ code: 'BUDGET_INVALID_TRANSITION' });

      const open = await approved(org, stop);
      const closed = await api.budget.closeBudget(
        { id: open.id, rowVersion: open.rowVersion },
        org.ctx,
      );
      await expect(
        api.budget.setBudgetPolicy(
          { id: closed.id, rowVersion: closed.rowVersion, policy },
          org.ctx,
        ),
      ).rejects.toMatchObject({ code: 'BUDGET_INVALID_TRANSITION' });

      const base = await approved(org, stop);
      gate.holdBudget = true;
      try {
        const held = await api.budget.reviseBudget(
          {
            id: base.id,
            rowVersion: base.rowVersion,
            lines: [{ accountId: org.acct['5400'] ?? '', amount: 2_000n }],
          },
          org.ctx,
        );
        expect(held.status).toBe('submitted');
        await expect(
          api.budget.setBudgetPolicy({ id: held.id, rowVersion: held.rowVersion, policy }, org.ctx),
        ).rejects.toMatchObject({ code: 'BUDGET_INVALID_TRANSITION' });
      } finally {
        gate.holdBudget = false;
      }
    });

    it('refuses a stale row version', async () => {
      const org = await newOrg();
      const api = t.core.api;
      const budget = await approved(org, stop);
      const policy = { requisition: 'stop', order: 'stop', actual: 'stop' } as const;
      await api.budget.setBudgetPolicy(
        { id: budget.id, rowVersion: budget.rowVersion, policy },
        org.ctx,
      );
      await expect(
        api.budget.setBudgetPolicy(
          { id: budget.id, rowVersion: budget.rowVersion, policy },
          org.ctx,
        ),
      ).rejects.toMatchObject({ code: 'BUDGET_VERSION_CONFLICT' });
    });
  });
});
