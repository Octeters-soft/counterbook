// SPDX-License-Identifier: MIT
import { defineService, NotFound } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { allAccounts } from './accounts.js';
import type { AccountRow } from './accounts.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { addDays, daysBetween } from './dates.js';
import { ACCOUNT_PREFIX, accountAddress, Dimensions, IsoDate, parseAddress } from './model.js';
import { payment, invoice } from './schema.js';
import { entriesFor } from './reports.js';
import { findTrade, balanceSideOf, sign, tradeTotals } from './trade.js';

const SIDE_ROLE = { receivable: 'customer', payable: 'supplier' } as const;
type AgeingSide = keyof typeof SIDE_ROLE;

function dims(d: Record<string, string> | undefined) {
  return d && Object.keys(d).length ? { dimensions: d } : {};
}

async function partyAccounts(ctx: ServiceContext, role?: string): Promise<AccountRow[]> {
  return (await allAccounts(ctx)).filter(
    (a) => !a.isGroup && a.partyRole !== null && (role === undefined || a.partyRole === role),
  );
}

function compareKey(a: { date: string; seq: string }, b: { date: string; seq: string }): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  const d = BigInt(a.seq) - BigInt(b.seq);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

const Cursor = z.string().regex(/^\d{4}-\d{2}-\d{2}\|\d+$/);

const StatementLine = z.object({
  date: z.string(),
  seq: z.string(),
  transactionId: z.string(),
  accountId: z.string(),
  account: z.string(),
  openItem: z.object({ side: z.enum(['dr', 'cr']), documentId: z.string() }).nullable(),
  postedEntryId: z.string().nullable(),
  kind: z.string().nullable(),
  action: z.string().nullable(),
  documentType: z.string().nullable(),
  documentId: z.string().nullable(),
  number: z.string().nullable(),
  description: z.string().nullable(),
  debit: z.bigint(),
  credit: z.bigint(),
  balance: z.bigint(),
});

const StatementOutput = z.object({
  partyId: z.string(),
  role: z.string().nullable(),
  from: z.string(),
  to: z.string(),
  opening: z.bigint(),
  debit: z.bigint(),
  credit: z.bigint(),
  closing: z.bigint(),
  totalLines: z.number().int(),
  lines: z.array(StatementLine),
  next: z.string().nullable(),
});

async function partyStatement(
  ctx: ServiceContext,
  input: {
    partyId: string;
    role?: string | undefined;
    from: string;
    to: string;
    dimensions?: Record<string, string> | undefined;
    showAllocations: boolean;
    limit: number;
    after?: string | undefined;
  },
): Promise<z.output<typeof StatementOutput>> {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const ledger = ctx.plugin(ledgerRef);
  let opening = 0n;
  const postings = [];
  for (const acc of await partyAccounts(ctx, input.role)) {
    const prefix = `${ACCOUNT_PREFIX}${acc.id}:party:${input.partyId}`;
    const before = await ledger.balances({
      book: 'gl',
      accountPrefix: prefix,
      asset,
      groupDepth: 4,
      asOf: addDays(input.from, -1),
      ...dims(input.dimensions),
    });
    opening += before.filter((b) => b.account === prefix).reduce((t, b) => t + b.posted, 0n);
    let after: string | undefined;
    for (;;) {
      const page = await ledger.listPostings({
        book: 'gl',
        accountPrefix: prefix,
        asset,
        from: input.from,
        to: input.to,
        limit: 1000,
        ...dims(input.dimensions),
        ...(after ? { after } : {}),
      });
      postings.push(...page.items);
      if (!page.next) break;
      after = page.next;
    }
  }
  const entries = await entriesFor(ctx, [...new Set(postings.map((p) => p.transactionId))]);
  let shown = postings;
  if (!input.showAllocations) {
    const net = new Map<string, bigint>();
    for (const p of postings) net.set(p.transactionId, (net.get(p.transactionId) ?? 0n) + p.amount);
    shown = postings.filter(
      (p) => entries.get(p.transactionId)?.kind !== 'allocation' || net.get(p.transactionId) !== 0n,
    );
  }
  const sorted = shown
    .map((p) => ({ ...p, date: p.effectiveDate }))
    .sort((a, b) => compareKey(a, b));
  let running = opening;
  let debit = 0n;
  let credit = 0n;
  const lines = sorted.map((p) => {
    running += p.amount;
    if (p.amount > 0n) debit += p.amount;
    else credit -= p.amount;
    const e = entries.get(p.transactionId);
    const parsed = parseAddress(p.account);
    return {
      date: p.date,
      seq: p.seq,
      transactionId: p.transactionId,
      accountId: parsed?.accountId ?? '',
      account: p.account,
      openItem:
        parsed?.side && parsed.documentId
          ? { side: parsed.side, documentId: parsed.documentId }
          : null,
      postedEntryId: e?.id ?? null,
      kind: e?.kind ?? null,
      action: e?.action ?? null,
      documentType: e?.documentType ?? null,
      documentId: e?.documentId ?? null,
      number: e?.number ?? null,
      description: e?.description ?? null,
      debit: p.amount > 0n ? p.amount : 0n,
      credit: p.amount < 0n ? -p.amount : 0n,
      balance: running,
    };
  });
  let start = 0;
  if (input.after) {
    const [date = '', seq = '0'] = input.after.split('|');
    const cursor = { date, seq };
    start = lines.findIndex((l) => compareKey(l, cursor) > 0);
    if (start < 0) start = lines.length;
  }
  const page = lines.slice(start, start + input.limit);
  const last = page.at(-1);
  return {
    partyId: input.partyId,
    role: input.role ?? null,
    from: input.from,
    to: input.to,
    opening,
    debit,
    credit,
    closing: running,
    totalLines: lines.length,
    lines: page,
    next: last && start + input.limit < lines.length ? `${last.date}|${last.seq}` : null,
  };
}

const AgeingColumn = z.enum(['bucket', 'unapplied', 'retention', 'advance']);

const AgeingItem = z.object({
  partyId: z.string(),
  accountId: z.string(),
  account: z.string(),
  column: AgeingColumn,
  bucket: z.number().int().nullable(),
  documentType: z.string().nullable(),
  documentId: z.string().nullable(),
  number: z.string().nullable(),
  documentDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  days: z.number().int().nullable(),
  amount: z.bigint(),
});

const AgeingAmounts = z.object({
  buckets: z.array(z.bigint()),
  unapplied: z.bigint(),
  retention: z.bigint(),
  advance: z.bigint(),
  total: z.bigint(),
});

const AgeingOutput = z.object({
  side: z.enum(['receivable', 'payable']),
  asOf: z.string(),
  basis: z.enum(['due', 'document']),
  labels: z.array(z.string()),
  parties: z.array(AgeingAmounts.extend({ partyId: z.string() })),
  totals: AgeingAmounts,
  items: z.array(AgeingItem),
});

function labelsOf(buckets: readonly number[]): string[] {
  const out = ['current'];
  buckets.forEach((b, i) => {
    const next = buckets[i + 1];
    out.push(next === undefined ? `${b}+` : `${b}-${next - 1}`);
  });
  return out;
}

function bucketOf(buckets: readonly number[], days: number): number {
  let idx = 0;
  buckets.forEach((b, i) => {
    if (days >= b) idx = i + 1;
  });
  return idx;
}

interface ItemInfo {
  documentType: string;
  number: string | null;
  documentDate: string;
  dueDate: string;
}

async function itemInfo(
  ctx: ServiceContext,
  ids: readonly string[],
): Promise<Map<string, ItemInfo>> {
  const out = new Map<string, ItemInfo>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const trades = await ctx.tx
      .select()
      .from(invoice)
      .where(and(eq(invoice.organizationId, ctx.organizationId), inArray(invoice.id, chunk)));
    for (const t of trades) {
      out.set(t.id, {
        documentType: `accounting.${t.kind}`,
        number: t.number,
        documentDate: t.documentDate,
        dueDate: t.dueDate,
      });
    }
    const pays = await ctx.tx
      .select()
      .from(payment)
      .where(and(eq(payment.organizationId, ctx.organizationId), inArray(payment.id, chunk)));
    for (const p of pays) {
      out.set(p.id, {
        documentType: `accounting.${p.kind}`,
        number: p.number,
        documentDate: p.postingDate,
        dueDate: p.postingDate,
      });
    }
  }
  return out;
}

function emptyAmounts(n: number) {
  return {
    buckets: Array.from({ length: n }, () => 0n),
    unapplied: 0n,
    retention: 0n,
    advance: 0n,
    total: 0n,
  };
}

async function ageing(
  ctx: ServiceContext,
  input: {
    side: AgeingSide;
    asOf: string;
    buckets: number[];
    basis: 'due' | 'document';
    partyIds?: string[] | undefined;
    dimensions?: Record<string, string> | undefined;
  },
): Promise<z.output<typeof AgeingOutput>> {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const natural = input.side === 'receivable' ? 1n : -1n;
  const parties = input.partyIds ? new Set(input.partyIds) : undefined;
  const raw = [];
  for (const acc of await partyAccounts(ctx, SIDE_ROLE[input.side])) {
    const rows = await ctx.plugin(ledgerRef).balances({
      book: 'gl',
      accountPrefix: `${ACCOUNT_PREFIX}${acc.id}:party:`,
      asset,
      asOf: input.asOf,
      nonZero: true,
      ...dims(input.dimensions),
    });
    for (const b of rows) {
      const parsed = parseAddress(b.account);
      if (!parsed?.partyId || (parties && !parties.has(parsed.partyId))) continue;
      if (b.posted === 0n) continue;
      raw.push({ acc, address: b.account, parsed, amount: natural * b.posted });
    }
  }
  const info = await itemInfo(ctx, [
    ...new Set(raw.flatMap((r) => (r.parsed.documentId ? [r.parsed.documentId] : []))),
  ]);
  const n = input.buckets.length + 1;
  const byParty = new Map<string, ReturnType<typeof emptyAmounts>>();
  const totals = emptyAmounts(n);
  const items = [];
  for (const r of raw) {
    const partyId = r.parsed.partyId ?? '';
    const docId = r.parsed.documentId ?? null;
    const meta = docId ? info.get(docId) : undefined;
    const column: z.output<typeof AgeingColumn> =
      r.acc.subtype === 'retention'
        ? 'retention'
        : r.acc.subtype === 'advance'
          ? 'advance'
          : docId
            ? 'bucket'
            : 'unapplied';
    const anchor = meta ? (input.basis === 'due' ? meta.dueDate : meta.documentDate) : null;
    const days = anchor ? daysBetween(anchor, input.asOf) : null;
    const bucket = column === 'bucket' ? bucketOf(input.buckets, days ?? 0) : null;
    const target = byParty.get(partyId) ?? emptyAmounts(n);
    byParty.set(partyId, target);
    for (const t of [target, totals]) {
      if (bucket !== null) t.buckets[bucket] = (t.buckets[bucket] ?? 0n) + r.amount;
      else t[column as 'unapplied' | 'retention' | 'advance'] += r.amount;
      t.total += r.amount;
    }
    items.push({
      partyId,
      accountId: r.acc.id,
      account: r.address,
      column,
      bucket,
      documentType: meta?.documentType ?? null,
      documentId: docId,
      number: meta?.number ?? null,
      documentDate: meta?.documentDate ?? null,
      dueDate: meta?.dueDate ?? null,
      days,
      amount: r.amount,
    });
  }
  items.sort((a, b) =>
    a.partyId !== b.partyId
      ? a.partyId < b.partyId
        ? -1
        : 1
      : a.account < b.account
        ? -1
        : a.account > b.account
          ? 1
          : 0,
  );
  return {
    side: input.side,
    asOf: input.asOf,
    basis: input.basis,
    labels: labelsOf(input.buckets),
    parties: [...byParty.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([partyId, a]) => ({ partyId, ...a })),
    totals,
    items,
  };
}

const OutstandingOutput = z.object({
  documentType: z.string(),
  documentId: z.string(),
  number: z.string().nullable(),
  partyId: z.string(),
  status: z.string(),
  account: z.string(),
  side: z.enum(['dr', 'cr']),
  original: z.bigint(),
  outstanding: z.bigint(),
  retention: z.object({ account: z.string(), outstanding: z.bigint() }).nullable(),
  asOf: z.string().nullable(),
});

async function documentOutstanding(
  ctx: ServiceContext,
  input: { documentId: string; asOf?: string | undefined },
): Promise<z.output<typeof OutstandingOutput>> {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  const ledger = ctx.plugin(ledgerRef);
  const balanceOf = async (address: string) =>
    (
      await ledger.getBalance({
        book: 'gl',
        account: address,
        asset,
        ...(input.asOf ? { asOf: input.asOf } : {}),
      })
    ).posted;
  const trade = await findTrade(ctx, input.documentId);
  if (trade) {
    const side = balanceSideOf(trade);
    const party = { id: trade.partyId, openItem: { side, documentId: trade.id } };
    const address = accountAddress(trade.controlAccountId, party);
    const totals = await tradeTotals(ctx, trade);
    const live = trade.status === 'posted' || trade.status === 'reversed';
    const retentionAddress = trade.retentionAccountId
      ? accountAddress(trade.retentionAccountId, party)
      : null;
    return {
      documentType: `accounting.${trade.kind}`,
      documentId: trade.id,
      number: trade.number,
      partyId: trade.partyId,
      status: trade.status,
      account: address,
      side,
      original: totals.receivable,
      outstanding: live ? sign(side) * (await balanceOf(address)) : 0n,
      retention: retentionAddress
        ? {
            account: retentionAddress,
            outstanding: live ? sign(side) * (await balanceOf(retentionAddress)) : 0n,
          }
        : null,
      asOf: input.asOf ?? null,
    };
  }
  const [pay] = await ctx.tx
    .select()
    .from(payment)
    .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, input.documentId)));
  if (!pay) throw new NotFound({ entity: 'accounting.document', id: input.documentId });
  const side = pay.kind === 'receipt' ? 'cr' : 'dr';
  const advance = pay.purpose === 'advance';
  const address = advance
    ? accountAddress(pay.remainderAccountId, {
        id: pay.partyId,
        openItem: { side, documentId: pay.id },
      })
    : accountAddress(pay.remainderAccountId, { id: pay.partyId });
  const live = advance && (pay.status === 'posted' || pay.status === 'reversed');
  return {
    documentType: `accounting.${pay.kind}`,
    documentId: pay.id,
    number: pay.number,
    partyId: pay.partyId,
    status: pay.status,
    account: address,
    side,
    original: pay.amount,
    outstanding: live ? sign(side) * (await balanceOf(address)) : 0n,
    retention: null,
    asOf: input.asOf ?? null,
  };
}

export const receivableServices = {
  partyStatement: defineService({
    input: z
      .object({
        partyId: z.uuid(),
        role: z.string().min(1).max(64).optional(),
        from: IsoDate,
        to: IsoDate,
        dimensions: Dimensions.optional(),
        showAllocations: z.boolean().default(true),
        limit: z.number().int().min(1).max(1000).default(500),
        after: Cursor.optional(),
      })
      .refine((v) => v.from <= v.to, { error: 'from must not be after to', path: ['from'] }),
    output: StatementOutput,
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => partyStatement(ctx, input),
  }),

  ageing: defineService({
    input: z.object({
      side: z.enum(['receivable', 'payable']),
      asOf: IsoDate,
      buckets: z
        .array(z.number().int().min(0).max(10_000))
        .min(1)
        .max(20)
        .refine((b) => b.every((v, i) => i === 0 || v > (b[i - 1] ?? 0)), 'Must be ascending'),
      basis: z.enum(['due', 'document']).default('due'),
      partyIds: z.array(z.uuid()).max(1000).optional(),
      dimensions: Dimensions.optional(),
    }),
    output: AgeingOutput,
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => ageing(ctx, input),
  }),

  documentOutstanding: defineService({
    input: z.object({ documentId: z.uuid(), asOf: IsoDate.optional() }),
    output: OutstandingOutput,
    permission: 'accounting.report.read',
    kind: 'query',
    handler: (input, ctx) => documentOutstanding(ctx, input),
  }),
};
