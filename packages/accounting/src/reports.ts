// SPDX-License-Identifier: MIT
import { defineService } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { allAccounts, depthOf, treeOrder } from './accounts.js';
import type { AccountRow } from './accounts.js';
import { fiscalYearAt, functionalAsset, requireSettings } from './calendar.js';
import { addDays } from './dates.js';
import {
  ACCOUNT_PREFIX,
  AccountingDimensionUnknown,
  DimensionKey,
  Dimensions,
  dimensionsPoint,
  IsoDate,
  isDebitNormal,
  parseAddress,
} from './model.js';
import type { AccountType } from './model.js';
import {
  ACCOUNT_TYPES,
  CASH_FLOW_CATEGORIES,
  dimensionType,
  dimensionValue,
  guarantee,
  postedEntry,
  postedEntryLedgerLink,
} from './schema.js';
import { closingPostings, hasDims } from './year.js';
import type { ClosingLine } from './year.js';

type Balances = Map<string, bigint>;

interface Chart {
  readonly rows: AccountRow[];
  readonly byId: Map<string, AccountRow>;
  readonly ordered: AccountRow[];
}

async function chart(ctx: ServiceContext): Promise<Chart> {
  const rows = await allAccounts(ctx);
  return { rows, byId: new Map(rows.map((r) => [r.id, r])), ordered: treeOrder(rows) };
}

function natural(type: AccountType, signed: bigint): bigint {
  return isDebitNormal(type) ? signed : -signed;
}

async function signedBalances(
  ctx: ServiceContext,
  asset: string,
  q: { asOf?: string | undefined; dimensions?: Readonly<Record<string, string>> | undefined },
): Promise<Balances> {
  const rows = await ctx.plugin(ledgerRef).balances({
    book: 'gl',
    accountPrefix: ACCOUNT_PREFIX,
    asset,
    groupDepth: 2,
    ...(q.asOf ? { asOf: q.asOf } : {}),
    ...(q.dimensions && Object.keys(q.dimensions).length
      ? { dimensions: { ...q.dimensions } }
      : {}),
  });
  const out: Balances = new Map();
  for (const r of rows) {
    const id = parseAddress(r.account)?.accountId;
    if (id) out.set(id, (out.get(id) ?? 0n) + r.posted);
  }
  return out;
}

const GroupBy = z.object({
  key: DimensionKey,
  values: z.array(z.string().min(1).max(255)).max(500).optional(),
});
type GroupBy = z.output<typeof GroupBy>;

async function groupValues(ctx: ServiceContext, groupBy: GroupBy): Promise<string[]> {
  if (groupBy.values) return groupBy.values;
  const provider = ctx.extensions(dimensionsPoint).find((p) => p.key === groupBy.key);
  if (provider) {
    return provider.list ? (await provider.list(ctx, { limit: 1000 })).map((v) => v.value) : [];
  }
  const [type] = await ctx.tx
    .select({ key: dimensionType.key })
    .from(dimensionType)
    .where(
      and(eq(dimensionType.organizationId, ctx.organizationId), eq(dimensionType.key, groupBy.key)),
    );
  if (!type) throw new AccountingDimensionUnknown({ key: groupBy.key });
  const rows = await ctx.tx
    .select({ code: dimensionValue.code })
    .from(dimensionValue)
    .where(
      and(
        eq(dimensionValue.organizationId, ctx.organizationId),
        eq(dimensionValue.typeKey, groupBy.key),
      ),
    );
  return rows.map((r) => r.code).sort();
}

interface Slice {
  readonly group: string | null;
  readonly dimensions: Record<string, string>;
}

async function slices(
  ctx: ServiceContext,
  dimensions: Record<string, string> | undefined,
  groupBy: GroupBy | undefined,
): Promise<Slice[] | undefined> {
  if (!groupBy) return undefined;
  const values = await groupValues(ctx, groupBy);
  return [
    ...values.map((v) => ({ group: v, dimensions: { ...dimensions, [groupBy.key]: v } })),
    { group: null, dimensions: dimensions ?? {} },
  ];
}

async function balancesBySlice(
  ctx: ServiceContext,
  asset: string,
  asOf: string | undefined,
  list: readonly Slice[],
): Promise<Balances[]> {
  const out: Balances[] = [];
  for (const s of list) {
    if (s.group !== null) {
      out.push(await signedBalances(ctx, asset, { asOf, dimensions: s.dimensions }));
      continue;
    }
    const rest = await signedBalances(ctx, asset, { asOf, dimensions: s.dimensions });
    for (const b of out) for (const [id, v] of b) rest.set(id, (rest.get(id) ?? 0n) - v);
    out.push(rest);
  }
  return out;
}

const AccountColumns = {
  accountId: z.string(),
  code: z.string(),
  name: z.string(),
  type: z.enum(ACCOUNT_TYPES),
  subtype: z.string().nullable(),
  parentId: z.string().nullable(),
  depth: z.number().int(),
  isGroup: z.boolean(),
};

function accountColumns(row: AccountRow, c: Chart) {
  return {
    accountId: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    subtype: row.subtype,
    parentId: row.parentId,
    depth: depthOf(row, c.byId),
    isGroup: row.isGroup,
  };
}

function rollUp<T>(
  c: Chart,
  rows: readonly AccountRow[],
  leaf: (r: AccountRow) => T[],
  add: (a: T, b: T) => T,
  zero: () => T,
  width: number,
): Map<string, T[]> {
  const values = new Map<string, T[]>();
  const visit = (r: AccountRow): T[] => {
    const known = values.get(r.id);
    if (known) return known;
    let v: T[];
    if (r.isGroup) {
      v = Array.from({ length: width }, zero);
      for (const child of c.rows.filter((x) => x.parentId === r.id)) {
        const cv = visit(child);
        v = v.map((x, i) => add(x, cv[i] ?? zero()));
      }
    } else {
      v = leaf(r);
    }
    values.set(r.id, v);
    return v;
  };
  for (const r of rows) visit(r);
  return values;
}

const TrialBalanceRow = z.object({
  ...AccountColumns,
  group: z.string().nullable(),
  opening: z.bigint(),
  debit: z.bigint(),
  credit: z.bigint(),
  balance: z.bigint(),
});

const ReportFilter = {
  dimensions: Dimensions.optional(),
  includeZero: z.boolean().default(false),
};

interface TbCell {
  opening: bigint;
  debit: bigint;
  credit: bigint;
  balance: bigint;
}

async function trialBalance(
  ctx: ServiceContext,
  input: {
    asOf?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    dimensions?: Record<string, string> | undefined;
    groupBy?: GroupBy | undefined;
    includeZero: boolean;
  },
) {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const c = await chart(ctx);
  const to = input.to ?? input.asOf;
  const from = input.from;
  const list = (await slices(ctx, input.dimensions, input.groupBy)) ?? [
    { group: null, dimensions: input.dimensions ?? {} },
  ];
  const closing = await balancesBySlice(ctx, asset, to, list);
  const opening = from
    ? await balancesBySlice(ctx, asset, addDays(from, -1), list)
    : list.map(() => new Map<string, bigint>());
  const rows: z.input<typeof TrialBalanceRow>[] = [];
  const totals = { debit: 0n, credit: 0n };
  list.forEach((slice, i) => {
    const close = closing[i] ?? new Map<string, bigint>();
    const open = opening[i] ?? new Map<string, bigint>();
    const cells = rollUp<TbCell>(
      c,
      c.ordered,
      (r) => {
        const o = open.get(r.id) ?? 0n;
        const cl = close.get(r.id) ?? 0n;
        const move = cl - o;
        return [
          {
            opening: natural(r.type, o),
            debit: move > 0n ? move : 0n,
            credit: move < 0n ? -move : 0n,
            balance: natural(r.type, cl),
          },
        ];
      },
      (a, b) => ({
        opening: a.opening + b.opening,
        debit: a.debit + b.debit,
        credit: a.credit + b.credit,
        balance: a.balance + b.balance,
      }),
      () => ({ opening: 0n, debit: 0n, credit: 0n, balance: 0n }),
      1,
    );
    for (const r of c.ordered) {
      const cell = cells.get(r.id)?.[0];
      if (!cell) continue;
      const empty = !cell.opening && !cell.debit && !cell.credit && !cell.balance;
      if (empty && !input.includeZero) continue;
      if (!r.isGroup) {
        totals.debit += cell.debit;
        totals.credit += cell.credit;
      }
      rows.push({ ...accountColumns(r, c), group: slice.group, ...cell });
    }
  });
  return { from: from ?? null, to: to ?? null, groupBy: input.groupBy?.key ?? null, rows, totals };
}

function inSlice(
  line: ClosingLine,
  slice: Slice,
  groupBy: GroupBy | undefined,
  groupValues: readonly string[],
): boolean {
  if (!hasDims(line.dimensions, slice.dimensions)) return false;
  if (slice.group !== null || !groupBy) return true;
  const value = line.dimensions[groupBy.key];
  return value === undefined || !groupValues.includes(value);
}

async function profitAndLoss(
  ctx: ServiceContext,
  input: {
    periods: { from: string; to: string }[];
    dimensions?: Record<string, string> | undefined;
    groupBy?: GroupBy | undefined;
    includeZero: boolean;
  },
) {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const c = await chart(ctx);
  const list = (await slices(ctx, input.dimensions, input.groupBy)) ?? [
    { group: null, dimensions: input.dimensions ?? {} },
  ];
  const columns: { from: string; to: string; group: string | null }[] = [];
  const movements: Balances[] = [];
  const spanFrom = input.periods.reduce(
    (min, p) => (p.from < min ? p.from : min),
    input.periods[0]?.from ?? '',
  );
  const spanTo = input.periods.reduce(
    (max, p) => (p.to > max ? p.to : max),
    input.periods[0]?.to ?? '',
  );
  const closing = spanFrom ? await closingPostings(ctx, spanFrom, spanTo) : [];
  const groups = input.groupBy ? await groupValues(ctx, input.groupBy) : [];
  for (const p of input.periods) {
    const close = await balancesBySlice(ctx, asset, p.to, list);
    const open = await balancesBySlice(ctx, asset, addDays(p.from, -1), list);
    list.forEach((slice, i) => {
      const m: Balances = new Map();
      for (const [id, v] of close[i] ?? []) m.set(id, v);
      for (const [id, v] of open[i] ?? []) m.set(id, (m.get(id) ?? 0n) - v);
      for (const line of closing) {
        if (line.effectiveDate < p.from || line.effectiveDate > p.to) continue;
        if (!inSlice(line, slice, input.groupBy, groups)) continue;
        const acc = c.byId.get(line.accountId);
        if (!acc || (acc.type !== 'income' && acc.type !== 'expense')) continue;
        m.set(line.accountId, (m.get(line.accountId) ?? 0n) - line.amount);
      }
      movements.push(m);
      columns.push({ from: p.from, to: p.to, group: slice.group });
    });
  }
  const pl = c.ordered.filter((r) => r.type === 'income' || r.type === 'expense');
  const values = rollUp<bigint>(
    c,
    pl,
    (r) => movements.map((m) => natural(r.type, m.get(r.id) ?? 0n)),
    (a, b) => a + b,
    () => 0n,
    columns.length,
  );
  const income = columns.map(() => 0n);
  const expense = columns.map(() => 0n);
  const rows = [];
  for (const r of pl) {
    const amounts = values.get(r.id) ?? [];
    if (!r.isGroup) {
      amounts.forEach((a, i) => {
        if (r.type === 'income') income[i] = (income[i] ?? 0n) + a;
        else expense[i] = (expense[i] ?? 0n) + a;
      });
    }
    if (!input.includeZero && amounts.every((a) => a === 0n)) continue;
    rows.push({ ...accountColumns(r, c), amounts });
  }
  return {
    columns,
    rows,
    totals: { income, expense, netProfit: income.map((v, i) => v - (expense[i] ?? 0n)) },
  };
}

async function balanceSheet(
  ctx: ServiceContext,
  input: { asOf: string[]; dimensions?: Record<string, string> | undefined; includeZero: boolean },
) {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const c = await chart(ctx);
  const closing: Balances[] = [];
  const currentYear: bigint[] = [];
  const priorYears: bigint[] = [];
  const earnings = (b: Balances) => {
    let sum = 0n;
    for (const [id, v] of b) {
      const t = c.byId.get(id)?.type;
      if (t === 'income' || t === 'expense') sum -= v;
    }
    return sum;
  };
  for (const asOf of input.asOf) {
    const b = await signedBalances(ctx, asset, { asOf, dimensions: input.dimensions });
    closing.push(b);
    const fy = await fiscalYearAt(ctx, asOf);
    const total = earnings(b);
    const prior = fy
      ? earnings(
          await signedBalances(ctx, asset, {
            asOf: addDays(fy.startDate, -1),
            dimensions: input.dimensions,
          }),
        )
      : 0n;
    priorYears.push(prior);
    currentYear.push(total - prior);
  }
  const bs = c.ordered.filter(
    (r) => r.type === 'asset' || r.type === 'liability' || r.type === 'equity',
  );
  const values = rollUp<bigint>(
    c,
    bs,
    (r) => closing.map((b) => natural(r.type, b.get(r.id) ?? 0n)),
    (a, b) => a + b,
    () => 0n,
    closing.length,
  );
  const sum = (type: AccountType) =>
    closing.map((_, i) =>
      bs
        .filter((r) => r.type === type && !r.isGroup)
        .reduce((acc, r) => acc + (values.get(r.id)?.[i] ?? 0n), 0n),
    );
  const assets = sum('asset');
  const liabilities = sum('liability');
  const equity = sum('equity').map((v, i) => v + (currentYear[i] ?? 0n) + (priorYears[i] ?? 0n));
  const rows = [];
  for (const r of bs) {
    const amounts = values.get(r.id) ?? [];
    if (!input.includeZero && amounts.every((a) => a === 0n)) continue;
    rows.push({ ...accountColumns(r, c), amounts });
  }
  return {
    columns: input.asOf.map((asOf) => ({ asOf })),
    rows,
    earnings: { currentYear, priorYears },
    totals: {
      assets,
      liabilities,
      equity,
      liabilitiesAndEquity: liabilities.map((v, i) => v + (equity[i] ?? 0n)),
    },
  };
}

const GlLine = z.object({
  date: z.string(),
  seq: z.string(),
  transactionId: z.string(),
  postedEntryId: z.string().nullable(),
  reference: z.string().nullable(),
  kind: z.string().nullable(),
  action: z.string().nullable(),
  documentType: z.string().nullable(),
  documentId: z.string().nullable(),
  number: z.string().nullable(),
  description: z.string().nullable(),
  memo: z.string().nullable(),
  partyId: z.string().nullable(),
  debit: z.bigint(),
  credit: z.bigint(),
  balance: z.bigint(),
  dimensions: z.record(z.string(), z.string()),
});

async function generalLedger(
  ctx: ServiceContext,
  input: {
    accountIds: string[];
    from: string;
    to: string;
    dimensions?: Record<string, string> | undefined;
    partyId?: string | undefined;
    offset: number;
    limit: number;
  },
) {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const c = await chart(ctx);
  const leaves: AccountRow[] = [];
  const addLeaves = (r: AccountRow) => {
    if (!r.isGroup) {
      if (!leaves.includes(r)) leaves.push(r);
      return;
    }
    for (const child of treeOrder(c.rows.filter((x) => x.parentId === r.id))) addLeaves(child);
  };
  for (const id of input.accountIds) {
    const r = c.byId.get(id);
    if (r) addLeaves(r);
  }
  const ledger = ctx.plugin(ledgerRef);
  const dims =
    input.dimensions && Object.keys(input.dimensions).length ? input.dimensions : undefined;
  const sections = [];
  for (const r of leaves) {
    const prefix = input.partyId
      ? `${ACCOUNT_PREFIX}${r.id}:party:${input.partyId}`
      : `${ACCOUNT_PREFIX}${r.id}`;
    const depth = input.partyId ? 4 : 2;
    const balanceAt = async (asOf: string) => {
      const rows = await ledger.balances({
        book: 'gl',
        accountPrefix: prefix,
        asset,
        groupDepth: depth,
        asOf,
        ...(dims ? { dimensions: dims } : {}),
      });
      return rows.filter((b) => b.account === prefix).reduce((acc, b) => acc + b.posted, 0n);
    };
    const opening = await balanceAt(addDays(input.from, -1));
    const postings = [];
    let after: string | undefined;
    for (;;) {
      const page = await ledger.listPostings({
        book: 'gl',
        accountPrefix: prefix,
        asset,
        from: input.from,
        to: input.to,
        limit: 1000,
        ...(dims ? { dimensions: dims } : {}),
        ...(after ? { after } : {}),
      });
      postings.push(...page.items);
      if (!page.next) break;
      after = page.next;
    }
    postings.sort((a, b) =>
      a.effectiveDate === b.effectiveDate
        ? Number(BigInt(a.seq) - BigInt(b.seq))
        : a.effectiveDate < b.effectiveDate
          ? -1
          : 1,
    );
    const entries = await entriesFor(ctx, [...new Set(postings.map((p) => p.transactionId))]);
    let running = opening;
    let debit = 0n;
    let credit = 0n;
    const lines = postings.map((p) => {
      running += p.amount;
      if (p.amount > 0n) debit += p.amount;
      else credit -= p.amount;
      const e = entries.get(p.transactionId);
      const memo = p.metadata.memo;
      return {
        date: p.effectiveDate,
        seq: p.seq,
        transactionId: p.transactionId,
        postedEntryId: e?.id ?? null,
        reference: e?.reference ?? null,
        kind: e?.kind ?? null,
        action: e?.action ?? null,
        documentType: e?.documentType ?? null,
        documentId: e?.documentId ?? null,
        number: e?.number ?? null,
        description: e?.description ?? null,
        memo: typeof memo === 'string' ? memo : null,
        partyId: parseAddress(p.account)?.partyId ?? null,
        debit: p.amount > 0n ? p.amount : 0n,
        credit: p.amount < 0n ? -p.amount : 0n,
        balance: natural(r.type, running),
        dimensions: p.dimensions,
      };
    });
    sections.push({
      ...accountColumns(r, c),
      opening: natural(r.type, opening),
      debit,
      credit,
      closing: natural(r.type, running),
      totalLines: lines.length,
      lines: lines.slice(input.offset, input.offset + input.limit),
    });
  }
  return { from: input.from, to: input.to, sections };
}

export async function entriesFor(ctx: ServiceContext, transactionIds: readonly string[]) {
  const out = new Map<string, typeof postedEntry.$inferSelect>();
  for (let i = 0; i < transactionIds.length; i += 500) {
    const ids = transactionIds.slice(i, i + 500);
    const rows = await ctx.tx
      .select({ transactionId: postedEntryLedgerLink.transactionId, entry: postedEntry })
      .from(postedEntryLedgerLink)
      .innerJoin(postedEntry, eq(postedEntry.id, postedEntryLedgerLink.postedEntryId))
      .where(
        and(
          eq(postedEntryLedgerLink.organizationId, ctx.organizationId),
          inArray(postedEntryLedgerLink.transactionId, ids),
        ),
      );
    for (const r of rows) out.set(r.transactionId, r.entry);
  }
  return out;
}

const AmountsRow = z.object({ ...AccountColumns, amounts: z.array(z.bigint()) });

async function cashFlow(
  ctx: ServiceContext,
  input: { from: string; to: string; dimensions?: Record<string, string> | undefined },
) {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const c = await chart(ctx);
  const pl = await profitAndLoss(ctx, {
    periods: [{ from: input.from, to: input.to }],
    ...(input.dimensions ? { dimensions: input.dimensions } : {}),
    includeZero: true,
  });
  const netProfit = pl.totals.netProfit[0] ?? 0n;
  const end = await signedBalances(ctx, asset, { asOf: input.to, dimensions: input.dimensions });
  const start = await signedBalances(ctx, asset, {
    asOf: addDays(input.from, -1),
    dimensions: input.dimensions,
  });
  const closing = await closingPostings(ctx, input.from, input.to);
  const closed = new Map<string, bigint>();
  for (const line of closing) {
    if (input.dimensions && !hasDims(line.dimensions, input.dimensions)) continue;
    const acc = c.byId.get(line.accountId);
    if (!acc || acc.type === 'income' || acc.type === 'expense') continue;
    if (acc.cashFlowCategory === 'cash') continue;
    closed.set(line.accountId, (closed.get(line.accountId) ?? 0n) + line.amount);
  }
  const sections = new Map<
    string,
    { accountId: string; code: string; name: string; amount: bigint }[]
  >();
  for (const category of CASH_FLOW_CATEGORIES) sections.set(category, []);
  let cashChange = 0n;
  for (const row of c.ordered) {
    if (row.isGroup) continue;
    const change = (end.get(row.id) ?? 0n) - (start.get(row.id) ?? 0n);
    if (row.cashFlowCategory === 'cash') {
      cashChange += change;
      continue;
    }
    if (row.type === 'income' || row.type === 'expense') continue;
    const amount = -(change - (closed.get(row.id) ?? 0n));
    if (amount === 0n) continue;
    const category = row.cashFlowCategory ?? 'operating';
    sections.get(category)?.push({ accountId: row.id, code: row.code, name: row.name, amount });
  }
  const operating = sections.get('operating') ?? [];
  operating.unshift({ accountId: '', code: '', name: 'Net profit', amount: netProfit });
  const presented = (['operating', 'investing', 'financing'] as const).map((category) => {
    const lines = sections.get(category) ?? [];
    return {
      category,
      lines,
      total: lines.reduce((sum, line) => sum + line.amount, 0n),
    };
  });
  const netCash = presented.reduce((sum, section) => sum + section.total, 0n);
  return { from: input.from, to: input.to, netProfit, sections: presented, netCash, cashChange };
}

async function contingentExposure(ctx: ServiceContext, input: { asOf: string }) {
  const rows = await ctx.tx
    .select()
    .from(guarantee)
    .where(and(eq(guarantee.organizationId, ctx.organizationId), eq(guarantee.status, 'active')));
  const items = rows
    .filter((row) => row.issueDate <= input.asOf && row.expiryDate > input.asOf)
    .map((row) => ({
      guaranteeId: row.id,
      direction: row.direction,
      type: row.type,
      counterpartyPartyId: row.counterpartyPartyId,
      referenceNo: row.referenceNo,
      amount: row.amount,
      currency: row.currency,
      expiryDate: row.expiryDate,
    }));
  const total = (direction: 'given' | 'received') =>
    items.filter((row) => row.direction === direction).reduce((sum, row) => sum + row.amount, 0n);
  return {
    asOf: input.asOf,
    guarantees: items,
    given: total('given'),
    received: total('received'),
  };
}

export const reportServices = {
  trialBalance: defineService({
    input: z
      .object({
        asOf: IsoDate.optional(),
        from: IsoDate.optional(),
        to: IsoDate.optional(),
        groupBy: GroupBy.optional(),
        ...ReportFilter,
      })
      .refine((v) => !(v.asOf && (v.from ?? v.to)), 'Use asOf or from/to, not both')
      .refine((v) => !v.from || v.to, 'from needs to'),
    output: z.object({
      from: z.string().nullable(),
      to: z.string().nullable(),
      groupBy: z.string().nullable(),
      rows: z.array(TrialBalanceRow),
      totals: z.object({ debit: z.bigint(), credit: z.bigint() }),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => trialBalance(ctx, input),
  }),

  generalLedger: defineService({
    input: z.object({
      accountIds: z.array(z.uuid()).min(1).max(100),
      from: IsoDate,
      to: IsoDate,
      dimensions: Dimensions.optional(),
      partyId: z.uuid().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(10_000).default(1000),
    }),
    output: z.object({
      from: z.string(),
      to: z.string(),
      sections: z.array(
        z.object({
          ...AccountColumns,
          opening: z.bigint(),
          debit: z.bigint(),
          credit: z.bigint(),
          closing: z.bigint(),
          totalLines: z.number().int(),
          lines: z.array(GlLine),
        }),
      ),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => generalLedger(ctx, input),
  }),

  profitAndLoss: defineService({
    input: z.object({
      periods: z
        .array(z.object({ from: IsoDate, to: IsoDate }))
        .min(1)
        .max(24),
      groupBy: GroupBy.optional(),
      ...ReportFilter,
    }),
    output: z.object({
      columns: z.array(
        z.object({ from: z.string(), to: z.string(), group: z.string().nullable() }),
      ),
      rows: z.array(AmountsRow),
      totals: z.object({
        income: z.array(z.bigint()),
        expense: z.array(z.bigint()),
        netProfit: z.array(z.bigint()),
      }),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => profitAndLoss(ctx, input),
  }),

  balanceSheet: defineService({
    input: z.object({ asOf: z.array(IsoDate).min(1).max(24), ...ReportFilter }),
    output: z.object({
      columns: z.array(z.object({ asOf: z.string() })),
      rows: z.array(AmountsRow),
      earnings: z.object({ currentYear: z.array(z.bigint()), priorYears: z.array(z.bigint()) }),
      totals: z.object({
        assets: z.array(z.bigint()),
        liabilities: z.array(z.bigint()),
        equity: z.array(z.bigint()),
        liabilitiesAndEquity: z.array(z.bigint()),
      }),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => balanceSheet(ctx, input),
  }),

  cashFlow: defineService({
    input: z.object({ from: IsoDate, to: IsoDate, dimensions: Dimensions.optional() }),
    output: z.object({
      from: z.string(),
      to: z.string(),
      netProfit: z.bigint(),
      sections: z.array(
        z.object({
          category: z.enum(['operating', 'investing', 'financing']),
          lines: z.array(
            z.object({
              accountId: z.string(),
              code: z.string(),
              name: z.string(),
              amount: z.bigint(),
            }),
          ),
          total: z.bigint(),
        }),
      ),
      netCash: z.bigint(),
      cashChange: z.bigint(),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => cashFlow(ctx, input),
  }),

  contingentExposure: defineService({
    input: z.object({ asOf: IsoDate }),
    output: z.object({
      asOf: z.string(),
      guarantees: z.array(
        z.object({
          guaranteeId: z.string(),
          direction: z.enum(['given', 'received']),
          type: z.string(),
          counterpartyPartyId: z.string(),
          referenceNo: z.string(),
          amount: z.bigint(),
          currency: z.string(),
          expiryDate: z.string(),
        }),
      ),
      given: z.bigint(),
      received: z.bigint(),
    }),
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => contingentExposure(ctx, input),
  }),
};
