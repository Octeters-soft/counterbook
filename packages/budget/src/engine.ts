// SPDX-License-Identifier: MIT
/**
 * The budget book. Approved amounts sit on `budget:line`, commitments are holds
 * from there into `budget:used`, and actuals are posted the same way. `budget:source` is only
 * the offset of the approved amounts.
 */
import { Conflict, Forbidden, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { accountingRef } from '@counterbook/accounting';
import { account as glAccount } from '@counterbook/accounting/schema';
import {
  clockPoint,
  LedgerHoldExceeded,
  LedgerReferenceReused,
  ledgerRef,
} from '@counterbook/ledger';
import { and, eq, gt, gte, inArray, lte, or, sql } from 'drizzle-orm';
import {
  BudgetAccountNotAllowed,
  BudgetBookProtected,
  BudgetExceeded,
  BudgetInvalid,
  BudgetLineOverlap,
  budgetExceeded,
} from './model.js';
import type { LineInput } from './model.js';
import {
  budget,
  budgetCommitment,
  budgetLine,
  budgetLineMonitor,
  budgetPostingPermit,
} from './schema.js';
import type { BudgetStatus, PendingLine, Policy, PolicyAction, Stage } from './schema.js';

export const BUDGET_BOOK = 'budget';

export function lineAddress(lineId: string): string {
  return `budget:line:${lineId}`;
}
export function usedAddress(lineId: string): string {
  return `budget:used:${lineId}`;
}
export function sourceAddress(budgetId: string): string {
  return `budget:source:${budgetId}`;
}

export interface GlAccount {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly subtype: string | null;
  readonly partyRole: string | null;
  readonly status: string;
}

export interface Chart {
  readonly byId: Map<string, GlAccount>;
  readonly children: Map<string, string[]>;
}

export async function loadChart(ctx: ServiceContext): Promise<Chart> {
  const rows = await ctx.tx
    .select({
      id: glAccount.id,
      parentId: glAccount.parentId,
      type: glAccount.type,
      subtype: glAccount.subtype,
      partyRole: glAccount.partyRole,
      status: glAccount.status,
    })
    .from(glAccount)
    .where(eq(glAccount.organizationId, ctx.organizationId));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const children = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    children.set(r.parentId, [...(children.get(r.parentId) ?? []), r.id]);
  }
  return { byId, children };
}

/** Income, expense, and fixed assets. Stock, bank and party accounts are refused. */
export function budgetable(account: GlAccount): boolean {
  if (account.partyRole) return false;
  if (account.subtype === 'stock' || account.subtype === 'bank') return false;
  if (account.type === 'income' || account.type === 'expense') return true;
  return account.type === 'asset' && account.subtype === 'fixedAsset';
}

/** Debit-positive amount, as a consumption of the budget. Income is consumed by a credit. */
export function consumptionOf(type: string, debitPositive: bigint): bigint {
  return type === 'income' ? -debitPositive : debitPositive;
}

export function subtreeIds(chart: Chart, root: string): Set<string> {
  const out = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const id = stack.pop();
    if (!id || out.has(id)) continue;
    out.add(id);
    for (const child of chart.children.get(id) ?? []) stack.push(child);
  }
  return out;
}

export function canonDims(dimensions: Readonly<Record<string, string>>): string {
  const entries = Object.entries(dimensions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

export function covers(
  spend: Readonly<Record<string, string>>,
  line: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(line).every(([key, value]) => spend[key] === value);
}

export async function functionalAsset(ctx: ServiceContext): Promise<string> {
  const s = await ctx.plugin(accountingRef).getSettings({});
  return `${s.functionalCurrency}/${String(s.currencyPrecision)}`;
}

export async function todayOf(ctx: ServiceContext): Promise<string> {
  const clock = ctx.extensions(clockPoint).at(-1);
  if (clock) return clock.today(ctx);
  return new Date().toISOString().slice(0, 10);
}

export async function nextNumber(ctx: ServiceContext, date: string): Promise<string> {
  const years = await ctx.plugin(accountingRef).listFiscalYears({});
  const fy = years.find((y) => y.startDate <= date && date <= y.endDate);
  return ctx.numbering.next('budget.budget', {
    date,
    tokens: { FY: fy?.code ?? date.slice(0, 4) },
  });
}

/** Clamp into the budget range so a future budget is visible for its whole span. */
export function postingDate(from: string, to: string, today: string): string {
  if (today < from) return from;
  if (today > to) return to;
  return today;
}

export function dayBefore(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export async function lockLines(ctx: ServiceContext, ids: readonly string[]): Promise<void> {
  for (const id of [...new Set(ids)].sort()) {
    await ctx.tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        'budget.line',
        ctx.organizationId,
        id,
      ])}, 0))`,
    );
  }
}

/** Records that the next budget-book write with this reference is ours. */
export async function claim(ctx: ServiceContext, reference: string): Promise<void> {
  await ctx.tx
    .insert(budgetPostingPermit)
    .values({ organizationId: ctx.organizationId, reference })
    .onConflictDoNothing();
}

export async function assertClaim(ctx: ServiceContext, reference: string): Promise<void> {
  const [row] = await ctx.tx
    .select({ reference: budgetPostingPermit.reference })
    .from(budgetPostingPermit)
    .where(
      and(
        eq(budgetPostingPermit.organizationId, ctx.organizationId),
        eq(budgetPostingPermit.reference, reference),
      ),
    );
  if (!row) throw new BudgetBookProtected({ reference });
}

export interface Figures {
  readonly amount: bigint;
  readonly consumed: bigint;
  readonly committed: bigint;
  readonly available: bigint;
}

export async function figures(
  ctx: ServiceContext,
  lineId: string,
  asset: string,
  asOf?: string,
): Promise<Figures> {
  const ledger = ctx.plugin(ledgerRef);
  const base = { book: BUDGET_BOOK, asset, ...(asOf ? { asOf } : {}) };
  const line = await ledger.getBalance({ ...base, account: lineAddress(lineId) });
  const used = await ledger.getBalance({ ...base, account: usedAddress(lineId) });
  // A date filters posted history. Commitments are holds, so they stay current.
  const live = asOf
    ? await ledger.getBalance({ book: BUDGET_BOOK, asset, account: usedAddress(lineId) })
    : used;
  const liveLine = asOf
    ? await ledger.getBalance({ book: BUDGET_BOOK, asset, account: lineAddress(lineId) })
    : line;
  return {
    amount: line.posted + used.posted,
    consumed: used.posted,
    committed: live.pendingIn,
    available: liveLine.available,
  };
}

async function postEntries(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    asset: string;
    budgetId: string;
    lineId: string;
    entries: { account: string; asset: string; amount: bigint }[];
  },
): Promise<void> {
  if (input.entries.every((e) => e.amount === 0n)) return;
  await claim(ctx, input.reference);
  try {
    await ctx.plugin(ledgerRef).post({
      book: BUDGET_BOOK,
      reference: input.reference,
      effectiveDate: input.date,
      metadata: { budgetId: input.budgetId, lineId: input.lineId },
      entries: input.entries,
    });
  } catch (err) {
    if (LedgerReferenceReused.is(err)) {
      throw new Conflict({ reason: 'budget reference' }, { cause: err });
    }
    throw err;
  }
}

/** Moves approved budget between a line and the budget's source account. */
export async function postFunding(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    asset: string;
    budgetId: string;
    lineId: string;
    /** Positive raises the approved amount. */
    delta: bigint;
  },
): Promise<void> {
  if (input.delta === 0n) return;
  await postEntries(ctx, {
    ...input,
    entries: [
      { account: lineAddress(input.lineId), asset: input.asset, amount: input.delta },
      { account: sourceAddress(input.budgetId), asset: input.asset, amount: -input.delta },
    ],
  });
}

/** Posts an actual: positive consumes the line, negative gives it back. */
export async function postActual(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    asset: string;
    budgetId: string;
    lineId: string;
    amount: bigint;
  },
): Promise<void> {
  if (input.amount === 0n) return;
  const existing = await ctx.plugin(ledgerRef).getTransactionByReference({
    book: BUDGET_BOOK,
    reference: input.reference,
  });
  if (existing) {
    const posted = existing.entries.find((e) => e.account === usedAddress(input.lineId))?.amount;
    if (posted !== input.amount) throw new Conflict({ reason: 'budget reference' });
    return;
  }
  await postEntries(ctx, {
    ...input,
    entries: [
      { account: lineAddress(input.lineId), asset: input.asset, amount: -input.amount },
      { account: usedAddress(input.lineId), asset: input.asset, amount: input.amount },
    ],
  });
}

export async function placeHold(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    asset: string;
    budgetId: string;
    lineId: string;
    amount: bigint;
    sourceId: string;
  },
): Promise<string> {
  await claim(ctx, input.reference);
  const hold = await ctx.plugin(ledgerRef).hold({
    book: BUDGET_BOOK,
    reference: input.reference,
    effectiveDate: input.date,
    metadata: { budgetId: input.budgetId, lineId: input.lineId, sourceId: input.sourceId },
    entries: [
      { account: lineAddress(input.lineId), asset: input.asset, amount: -input.amount },
      { account: usedAddress(input.lineId), asset: input.asset, amount: input.amount },
    ],
  });
  return hold.id;
}

export async function commitPortion(
  ctx: ServiceContext,
  input: {
    holdId: string;
    reference: string;
    date: string;
    asset: string;
    amount: bigint;
    budgetId: string;
    lineId: string;
  },
): Promise<void> {
  if (input.amount === 0n) return;
  await claim(ctx, input.reference);
  try {
    await ctx.plugin(ledgerRef).commitHold({
      holdId: input.holdId,
      reference: input.reference,
      effectiveDate: input.date,
      amounts: { [input.asset]: input.amount },
    });
  } catch (err) {
    if (LedgerReferenceReused.is(err))
      throw new Conflict({ reason: 'budget reference' }, { cause: err });
    if (LedgerHoldExceeded.is(err)) {
      throw new BudgetExceeded({
        budgetId: input.budgetId,
        lineId: input.lineId,
        amount: input.amount.toString(),
        available: err.params.remaining,
      });
    }
    throw err;
  }
}

export async function voidCommitment(
  ctx: ServiceContext,
  input: { holdId: string; reference: string; date: string },
): Promise<void> {
  await claim(ctx, input.reference);
  await ctx.plugin(ledgerRef).voidHold({
    holdId: input.holdId,
    reference: input.reference,
    effectiveDate: input.date,
  });
}

export interface MatchedLine {
  readonly budgetId: string;
  readonly lineId: string;
  readonly policy: Policy;
  readonly accountId: string;
}

/** Approved budgets (including one whose revision is held) whose line covers this spend. */
export async function matchingLines(
  ctx: ServiceContext,
  input: { date: string; accountId: string; dimensions: Record<string, string> },
): Promise<MatchedLine[]> {
  const chart = await loadChart(ctx);
  const budgets = await ctx.tx
    .select()
    .from(budget)
    .where(
      and(
        eq(budget.organizationId, ctx.organizationId),
        lte(budget.fromDate, input.date),
        gte(budget.toDate, input.date),
        or(
          eq(budget.status, 'approved'),
          and(eq(budget.status, 'submitted'), gt(budget.approvedVersion, 0)),
        ),
      ),
    );
  if (!budgets.length) return [];
  const lines = await ctx.tx
    .select()
    .from(budgetLine)
    .where(
      and(
        eq(budgetLine.organizationId, ctx.organizationId),
        eq(budgetLine.isRemoved, false),
        inArray(
          budgetLine.budgetId,
          budgets.map((b) => b.id),
        ),
      ),
    );
  const byBudget = new Map(budgets.map((b) => [b.id, b]));
  const out: MatchedLine[] = [];
  for (const line of lines) {
    const header = byBudget.get(line.budgetId);
    if (!header) continue;
    if (!subtreeIds(chart, line.accountId).has(input.accountId)) continue;
    if (!covers(input.dimensions, line.dimensions)) continue;
    out.push({
      budgetId: header.id,
      lineId: line.id,
      policy: header.policy,
      accountId: line.accountId,
    });
  }
  return out.sort((a, b) => (a.lineId < b.lineId ? -1 : 1));
}

/**
 * `stop` throws, `warn` emits and continues, `ignore` continues. A positive `override` with
 * `budget.override` is audited and allowed; without the permission the policy still applies
 * unless `strict` is set, in which case the call is forbidden.
 */
export async function enforce(
  ctx: ServiceContext,
  input: {
    stage: Stage;
    policy: Policy;
    budgetId: string;
    lineId: string;
    amount: bigint;
    asset: string;
    override: boolean;
    strict: boolean;
  },
): Promise<void> {
  if (input.amount <= 0n) return;
  const rule: PolicyAction = input.policy[input.stage];
  if (rule === 'ignore') return;
  const { available } = await figures(ctx, input.lineId, input.asset);
  if (input.amount <= available) return;
  if (input.override) {
    if (await ctx.can('budget.override')) {
      await ctx.audit({
        action: 'budget.override',
        entity: { type: 'budget.line', id: input.lineId },
        data: {
          stage: input.stage,
          amount: input.amount.toString(),
          available: available.toString(),
        },
      });
      return;
    }
    if (input.strict) {
      throw new Forbidden({ permission: 'budget.override', service: ctx.service });
    }
  }
  if (rule === 'stop') {
    throw new BudgetExceeded({
      budgetId: input.budgetId,
      lineId: input.lineId,
      amount: input.amount.toString(),
      available: available.toString(),
    });
  }
  await ctx.emit(budgetExceeded, {
    budgetId: input.budgetId,
    lineId: input.lineId,
    stage: input.stage,
    amount: input.amount.toString(),
    available: available.toString(),
  });
}

export async function syncMonitors(
  ctx: ServiceContext,
  lineId: string,
  amount: bigint,
  pcts: readonly number[],
  asset: string,
): Promise<void> {
  const existing = await ctx.tx
    .select()
    .from(budgetLineMonitor)
    .where(
      and(
        eq(budgetLineMonitor.budgetLineId, lineId),
        eq(budgetLineMonitor.organizationId, ctx.organizationId),
      ),
    );
  const want = new Set(amount > 0n ? pcts : []);
  const ledger = ctx.plugin(ledgerRef);
  for (const row of existing) {
    if (want.has(row.percent)) continue;
    await ledger.removeMonitor({ id: row.monitorId });
    await ctx.tx
      .delete(budgetLineMonitor)
      .where(
        and(
          eq(budgetLineMonitor.organizationId, ctx.organizationId),
          eq(budgetLineMonitor.budgetLineId, lineId),
          eq(budgetLineMonitor.percent, row.percent),
        ),
      );
  }
  for (const pct of want) {
    const threshold = (amount * BigInt(100 - pct)) / 100n;
    const found = existing.find((r) => r.percent === pct);
    const fields = {
      book: BUDGET_BOOK,
      accountPrefix: lineAddress(lineId),
      asset,
      part: 'available' as const,
      operator: 'lte' as const,
      threshold,
      description: `Budget line at ${String(pct)}% used`,
    };
    if (found) {
      await ledger.setMonitor({ id: found.monitorId, ...fields });
      continue;
    }
    const created = await ledger.setMonitor(fields);
    await ctx.tx.insert(budgetLineMonitor).values({
      organizationId: ctx.organizationId,
      budgetLineId: lineId,
      percent: pct,
      monitorId: created.id,
    });
  }
}

export function lineKey(accountId: string, dimensions: Readonly<Record<string, string>>): string {
  return `${accountId}|${canonDims(dimensions)}`;
}

export async function assertLines(
  ctx: ServiceContext,
  input: {
    budgetId: string;
    dimensionKeys: readonly string[];
    from: string;
    to: string;
    lines: readonly LineInput[];
  },
): Promise<void> {
  const chart = await loadChart(ctx);
  const periods = await ctx.plugin(accountingRef).listPeriods({ from: input.from, to: input.to });
  const periodIds = new Set(periods.map((p) => p.id));
  const keys = [...input.dimensionKeys].sort();
  const trees: { dims: string; ids: Set<string> }[] = [];
  for (const line of input.lines) {
    const account = chart.byId.get(line.accountId);
    if (!account || account.status !== 'active' || !budgetable(account)) {
      throw new BudgetAccountNotAllowed({ accountId: line.accountId });
    }
    const dimensions = line.dimensions ?? {};
    const got = Object.keys(dimensions).sort();
    if (got.length !== keys.length || got.some((key, i) => key !== keys[i])) {
      throw new BudgetInvalid({ reason: 'dimensions' });
    }
    if (Object.keys(dimensions).length) {
      const checked = await ctx.plugin(accountingRef).validateDimensions({
        dimensions,
        accountId: line.accountId,
      });
      if (!checked.valid) throw new BudgetInvalid({ reason: 'dimensions' });
    }
    if (line.phasing) {
      for (const periodId of Object.keys(line.phasing)) {
        if (!periodIds.has(periodId)) throw new BudgetInvalid({ reason: 'phasing' });
      }
    }
    const ids = subtreeIds(chart, line.accountId);
    const dims = canonDims(dimensions);
    for (const other of trees) {
      if (other.dims !== dims) continue;
      if ([...ids].some((id) => other.ids.has(id))) {
        throw new BudgetLineOverlap({ budgetId: input.budgetId });
      }
    }
    trees.push({ dims, ids });
  }
}

export function pendingOf(lines: readonly LineInput[], ids: readonly string[]): PendingLine[] {
  return lines.map((line, i) => ({
    id: ids[i] ?? uuidv7(),
    accountId: line.accountId,
    dimensions: line.dimensions ?? {},
    amount: line.amount.toString(),
    phasing: line.phasing
      ? Object.fromEntries(Object.entries(line.phasing).map(([k, v]) => [k, v.toString()]))
      : null,
  }));
}

export function isControlling(status: BudgetStatus, version: number): boolean {
  return status === 'approved' || (status === 'submitted' && version > 0);
}

export async function spokenFor(
  ctx: ServiceContext,
  lineId: string,
  asset: string,
): Promise<bigint> {
  const { consumed, committed } = await figures(ctx, lineId, asset);
  return consumed + committed;
}

export async function activeCommitments(ctx: ServiceContext, budgetId: string): Promise<number> {
  const rows = await ctx.tx
    .select({ id: budgetCommitment.id })
    .from(budgetCommitment)
    .where(
      and(
        eq(budgetCommitment.organizationId, ctx.organizationId),
        eq(budgetCommitment.budgetId, budgetId),
        eq(budgetCommitment.status, 'active'),
      ),
    );
  return rows.length;
}
