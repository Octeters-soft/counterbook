// SPDX-License-Identifier: MIT
import { defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { posting } from '@counterbook/ledger/schema';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { allAccounts, resolveAccount } from './accounts.js';
import { AccountingYearNotReady, fiscalYearEndClosed, parseAddress } from './model.js';
import type { JournalDraftLine } from './model.js';
import { lockCalendar } from './calendar.js';
import { postDraft } from './posting.js';
import {
  fiscalPeriod,
  fiscalYear,
  postedEntry,
  postedEntryLedgerLink,
  yearEndClose,
} from './schema.js';

export interface ClosingLine {
  readonly accountId: string;
  readonly dimensions: Record<string, string>;
  readonly amount: bigint;
  readonly effectiveDate: string;
}

function dimsOf(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string') out[key] = v;
  }
  return out;
}

function canon(dimensions: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(dimensions)
        .sort()
        .map((key) => [key, dimensions[key]]),
    ),
  );
}

/** The ledger's per-transaction entry limit (`ledger.post` input). */
const LEDGER_MAX_ENTRIES = 1000;
/** Buckets per closing part: at most two lines each (the bucket and its retained-earnings line). */
const CLOSE_PART_SIZE = Math.floor(LEDGER_MAX_ENTRIES / 2);

function closingLines(
  buckets: readonly { accountId: string; dimensions: Record<string, string>; amount: bigint }[],
  retainedId: string,
): JournalDraftLine[] {
  const byDimension = new Map<string, { dimensions: Record<string, string>; amount: bigint }>();
  const lines: JournalDraftLine[] = [];
  for (const bucket of buckets) {
    lines.push({
      account: { id: bucket.accountId },
      amount: -bucket.amount,
      ...(Object.keys(bucket.dimensions).length ? { dimensions: bucket.dimensions } : {}),
    });
    const key = canon(bucket.dimensions);
    const current = byDimension.get(key) ?? { dimensions: bucket.dimensions, amount: 0n };
    current.amount += bucket.amount;
    byDimension.set(key, current);
  }
  for (const row of byDimension.values()) {
    if (row.amount === 0n) continue;
    lines.push({
      account: { id: retainedId },
      amount: row.amount,
      ...(Object.keys(row.dimensions).length ? { dimensions: row.dimensions } : {}),
    });
  }
  return lines;
}

export function hasDims(
  actual: Readonly<Record<string, string>>,
  filter: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(filter).every(([key, value]) => actual[key] === value);
}

export async function closingPostings(
  ctx: ServiceContext,
  from: string,
  to: string,
): Promise<ClosingLine[]> {
  const rows = await ctx.tx
    .select({
      account: posting.account,
      dimensions: posting.dimensions,
      amount: posting.amount,
      effectiveDate: posting.effectiveDate,
    })
    .from(posting)
    .innerJoin(
      postedEntryLedgerLink,
      eq(postedEntryLedgerLink.transactionId, posting.transactionId),
    )
    .innerJoin(postedEntry, eq(postedEntry.id, postedEntryLedgerLink.postedEntryId))
    .where(
      and(
        eq(postedEntry.organizationId, ctx.organizationId),
        eq(postedEntry.kind, 'closing'),
        gte(posting.effectiveDate, from),
        lte(posting.effectiveDate, to),
      ),
    );
  const out: ClosingLine[] = [];
  for (const row of rows) {
    const accountId = parseAddress(row.account)?.accountId;
    if (!accountId) continue;
    out.push({
      accountId,
      dimensions: dimsOf(row.dimensions),
      amount: row.amount,
      effectiveDate: row.effectiveDate,
    });
  }
  return out;
}

async function incomeExpenseBalances(ctx: ServiceContext, from: string, to: string) {
  const chart = await allAccounts(ctx);
  const byId = new Map(chart.map((row) => [row.id, row]));
  const rows = await ctx.tx
    .select({
      account: posting.account,
      dimensions: posting.dimensions,
      amount: sql<string>`sum(${posting.amount})`.as('amount'),
    })
    .from(posting)
    .where(
      and(
        eq(posting.organizationId, ctx.organizationId),
        eq(posting.book, 'gl'),
        gte(posting.effectiveDate, from),
        lte(posting.effectiveDate, to),
      ),
    )
    .groupBy(posting.account, posting.dimensions);
  const buckets = new Map<
    string,
    { accountId: string; dimensions: Record<string, string>; amount: bigint }
  >();
  for (const row of rows) {
    const accountId = parseAddress(row.account)?.accountId;
    const acc = accountId ? byId.get(accountId) : undefined;
    if (!acc || acc.isGroup || (acc.type !== 'income' && acc.type !== 'expense')) continue;
    const dimensions = dimsOf(row.dimensions);
    const key = `${acc.id}:${canon(dimensions)}`;
    const current = buckets.get(key) ?? { accountId: acc.id, dimensions, amount: 0n };
    current.amount += BigInt(row.amount);
    buckets.set(key, current);
  }
  return [...buckets.values()].filter((b) => b.amount !== 0n);
}

export const yearServices = {
  closeFiscalYear: defineService({
    input: z.object({ fiscalYearId: z.uuid() }),
    output: z.object({
      fiscalYearId: z.string(),
      status: z.enum(['open', 'closed']),
      run: z.number().int(),
      posted: z.boolean(),
      reference: z.string().nullable(),
      postedEntryId: z.string().nullable(),
      netProfit: z.bigint(),
    }),
    permission: 'accounting.fiscalYear.close',
    kind: 'mutation',
    async handler(input, ctx) {
      await lockCalendar(ctx);
      const [fy] = await ctx.tx
        .select()
        .from(fiscalYear)
        .where(
          and(
            eq(fiscalYear.organizationId, ctx.organizationId),
            eq(fiscalYear.id, input.fiscalYearId),
          ),
        )
        .for('update');
      if (!fy) throw new NotFound({ entity: 'accounting.fiscalYear', id: input.fiscalYearId });
      const periods = await ctx.tx
        .select()
        .from(fiscalPeriod)
        .where(eq(fiscalPeriod.fiscalYearId, fy.id));
      if (periods.some((p) => p.status === 'open')) {
        throw new AccountingYearNotReady({ fiscalYearId: fy.id, reason: 'open_period' });
      }
      const ending = periods.find((p) => p.startDate <= fy.endDate && p.endDate >= fy.endDate);
      if (!ending || ending.status === 'hardClosed') {
        throw new AccountingYearNotReady({ fiscalYearId: fy.id, reason: 'hard_closed' });
      }
      const [latest] = await ctx.tx
        .select()
        .from(yearEndClose)
        .where(eq(yearEndClose.fiscalYearId, fy.id))
        .orderBy(desc(yearEndClose.runNumber))
        .limit(1);
      const balances = await incomeExpenseBalances(ctx, fy.startDate, fy.endDate);
      if (!balances.length) {
        await ctx.tx
          .update(fiscalYear)
          .set({ status: 'closed', updatedAt: new Date() })
          .where(eq(fiscalYear.id, fy.id));
        return {
          fiscalYearId: fy.id,
          status: 'closed' as const,
          run: latest?.runNumber ?? 0,
          posted: false,
          reference: latest?.reference ?? null,
          postedEntryId: latest?.postedEntryId ?? null,
          netProfit: latest?.netProfit ?? 0n,
        };
      }
      const retained = await resolveAccount(ctx, { mapping: 'retainedEarnings' }, {});
      const run = (latest?.runNumber ?? 0) + 1;
      const reference = `accounting:yearEnd:${fy.id}:${String(run)}`;
      const netProfit = -balances.reduce((sum, bucket) => sum + bucket.amount, 0n);
      // The ledger takes at most LEDGER_MAX_ENTRIES entries per transaction. Each part closes up
      // to CLOSE_PART_SIZE buckets plus one retained-earnings line per dimension set, so a part
      // never exceeds the limit. Every part balances on its own.
      let postedEntryId: string | undefined;
      for (let start = 0, part = 1; start < balances.length; start += CLOSE_PART_SIZE, part++) {
        const lines = closingLines(balances.slice(start, start + CLOSE_PART_SIZE), retained.id);
        const suffix = part === 1 ? '' : `:${String(part)}`;
        const posted = await postDraft(
          ctx,
          {
            postingDate: fy.endDate,
            description: `Close ${fy.code}`,
            source: { type: 'accounting.fiscalYear', id: fy.id },
            lines,
          },
          {
            reference: `${reference}${suffix}`,
            kind: 'closing',
            documentType: 'accounting.fiscalYear',
            documentId: fy.id,
            number: `YE-${fy.code}-${String(run)}${part === 1 ? '' : `-${String(part)}`}`,
          },
        );
        postedEntryId ??= posted.postedEntryId;
      }
      await ctx.tx.insert(yearEndClose).values({
        id: uuidv7(),
        organizationId: ctx.organizationId,
        fiscalYearId: fy.id,
        runNumber: run,
        reference,
        postingDate: fy.endDate,
        postedEntryId: postedEntryId ?? null,
        netProfit,
      });
      await ctx.tx
        .update(fiscalYear)
        .set({ status: 'closed', updatedAt: new Date() })
        .where(eq(fiscalYear.id, fy.id));
      await ctx.emit(fiscalYearEndClosed, {
        fiscalYearId: fy.id,
        run: String(run),
        netProfit: netProfit.toString(),
      });
      return {
        fiscalYearId: fy.id,
        status: 'closed' as const,
        run,
        posted: true,
        reference,
        postedEntryId: postedEntryId ?? null,
        netProfit,
      };
    },
  }),
};
