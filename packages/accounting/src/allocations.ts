// SPDX-License-Identifier: MIT
import { canonicalJson, Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { postable, resolveAccount } from './accounts.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { reversalDate } from './lifecycle.js';
import {
  accountAddress,
  AccountingAllocationInvalid,
  AccountingOverAllocation,
  AccountingPartyNotAllowed,
  AccountRefInput,
  allocationCreated,
  allocationReversed,
  Amount,
  Dimensions,
  IsoDate,
  parseAddress,
} from './model.js';
import { postDraft, reverseEntry } from './posting.js';
import { postedEntry, payment, settlement } from './schema.js';
import { findTrade, balanceSideOf, opposite, sign } from './trade.js';
import type { BalanceSide } from './trade.js';

type AllocationRow = typeof settlement.$inferSelect;

export interface OpenItem {
  readonly address: string;
  readonly accountId: string;
  readonly partyId: string;
  readonly side: BalanceSide;
  readonly documentType: string | null;
  readonly documentId: string | null;
  readonly dimensions: Readonly<Record<string, string>>;
}

export async function openItemOf(ctx: ServiceContext, documentId: string): Promise<OpenItem> {
  const trade = await findTrade(ctx, documentId);
  if (trade?.status === 'posted') {
    const side = balanceSideOf(trade);
    return {
      address: accountAddress(trade.controlAccountId, {
        id: trade.partyId,
        openItem: { side, documentId },
      }),
      accountId: trade.controlAccountId,
      partyId: trade.partyId,
      side,
      documentType: `accounting.${trade.kind}`,
      documentId,
      dimensions: trade.dimensions,
    };
  }
  const [pay] = await ctx.tx
    .select()
    .from(payment)
    .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, documentId)));
  if (pay?.status === 'posted' && pay.purpose === 'advance') {
    const side: BalanceSide = pay.kind === 'receipt' ? 'cr' : 'dr';
    return {
      address: accountAddress(pay.remainderAccountId, {
        id: pay.partyId,
        openItem: { side, documentId },
      }),
      accountId: pay.remainderAccountId,
      partyId: pay.partyId,
      side,
      documentType: `accounting.${pay.kind}`,
      documentId,
      dimensions: pay.dimensions,
    };
  }
  if (!trade && !pay) throw new NotFound({ entity: 'accounting.document', id: documentId });
  throw new AccountingAllocationInvalid({ reason: 'not_an_open_item' });
}

export const AllocationOutput = z.object({
  id: z.string(),
  partyId: z.string(),
  from: z.object({
    account: z.string(),
    documentType: z.string().nullable(),
    documentId: z.string().nullable(),
  }),
  to: z.object({ account: z.string(), documentType: z.string(), documentId: z.string() }),
  amount: z.bigint(),
  date: z.string(),
  dimensions: z.record(z.string(), z.string()),
  transactionId: z.string(),
  reversed: z.boolean(),
  createdAt: z.date(),
});
export type AllocationOutput = z.output<typeof AllocationOutput>;

async function reversedSet(
  ctx: ServiceContext,
  rows: readonly AllocationRow[],
): Promise<Set<string>> {
  if (!rows.length) return new Set();
  const refs = rows.map((r) => `${r.reference}:reverse`);
  const found = await ctx.tx
    .select({ reference: postedEntry.reference })
    .from(postedEntry)
    .where(
      and(eq(postedEntry.organizationId, ctx.organizationId), inArray(postedEntry.reference, refs)),
    );
  return new Set(found.map((f) => f.reference.slice(0, -':reverse'.length)));
}

function toOutput(row: AllocationRow, reversed: boolean): AllocationOutput {
  return {
    id: row.id,
    partyId: row.partyId,
    from: {
      account: row.fromAccount,
      documentType: row.fromDocumentType,
      documentId: row.fromDocumentId,
    },
    to: { account: row.toAccount, documentType: row.toDocumentType, documentId: row.toDocumentId },
    amount: row.amount,
    date: row.allocationDate,
    dimensions: row.dimensions,
    transactionId: row.transactionId,
    reversed,
    createdAt: row.createdAt,
  };
}

async function findAllocation(ctx: ServiceContext, id: string): Promise<AllocationRow | undefined> {
  const [row] = await ctx.tx
    .select()
    .from(settlement)
    .where(and(eq(settlement.organizationId, ctx.organizationId), eq(settlement.id, id)));
  return row;
}

const AllocateInput = z.object({
  id: z.uuid().optional(),
  from: z.union([
    z.object({ documentId: z.uuid() }).strict(),
    z.object({ partyAccount: z.object({ partyId: z.uuid(), account: AccountRefInput }) }).strict(),
  ]),
  to: z.object({ documentId: z.uuid() }),
  amount: Amount.refine((v) => v > 0n, 'Must be positive'),
  date: IsoDate,
  dimensions: Dimensions.optional(),
  description: z.string().max(2000).optional(),
});

async function bareItem(
  ctx: ServiceContext,
  input: { partyId: string; account: z.output<typeof AccountRefInput> },
  side: BalanceSide,
  amount: bigint,
  dimensions: Record<string, string>,
): Promise<OpenItem> {
  const acc = await resolveAccount(ctx, input.account, { partyId: input.partyId, dimensions });
  postable(acc);
  if (!acc.partyRole) throw new AccountingPartyNotAllowed({ accountId: acc.id });
  const address = accountAddress(acc.id, { id: input.partyId });
  const key = JSON.stringify(['accounting.partyAccount', ctx.organizationId, address]);
  await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const s = await requireSettings(ctx);
  const b = await ctx
    .plugin(ledgerRef)
    .getBalance({ book: 'gl', account: address, asset: functionalAsset(s) });
  const available = sign(side) * b.posted;
  if (available < amount) {
    throw new AccountingOverAllocation({
      account: address,
      outstanding: (available > 0n ? available : 0n).toString(),
      requested: amount.toString(),
    });
  }
  return {
    address,
    accountId: acc.id,
    partyId: input.partyId,
    side,
    documentType: null,
    documentId: null,
    dimensions,
  };
}

export async function allocateItems(
  ctx: ServiceContext,
  input: z.output<typeof AllocateInput>,
): Promise<AllocationOutput> {
  await requireSettings(ctx);
  const id = input.id ?? uuidv7();
  const to = await openItemOf(ctx, input.to.documentId);
  const from =
    'documentId' in input.from
      ? await openItemOf(ctx, input.from.documentId)
      : await bareItem(
          ctx,
          input.from.partyAccount,
          opposite(to.side),
          input.amount,
          input.dimensions ?? {},
        );
  if (from.partyId !== to.partyId) throw new AccountingAllocationInvalid({ reason: 'party' });
  if (from.side === to.side) throw new AccountingAllocationInvalid({ reason: 'same_side' });
  if (from.address === to.address) throw new AccountingAllocationInvalid({ reason: 'same_item' });
  const existing = await findAllocation(ctx, id);
  if (existing) {
    const same =
      existing.toDocumentId === input.to.documentId &&
      existing.amount === input.amount &&
      existing.allocationDate === input.date &&
      existing.fromAccount === from.address &&
      (existing.fromDocumentId ?? null) === from.documentId &&
      canonicalJson(existing.dimensions) === canonicalJson(from.dimensions);
    if (same) {
      return toOutput(existing, (await reversedSet(ctx, [existing])).has(existing.reference));
    }
    throw new Conflict({ reason: 'allocation id exists with other content' });
  }
  const reference = `accounting:allocation:${id}`;
  const leg = (item: OpenItem) => ({
    account: { id: item.accountId },
    amount: -sign(item.side) * input.amount,
    party: item.documentId
      ? { id: item.partyId, openItem: { side: item.side, documentId: item.documentId } }
      : { id: item.partyId },
    dimensions: { ...item.dimensions },
  });
  const posted = await postDraft(
    ctx,
    {
      postingDate: input.date,
      ...(input.description ? { description: input.description } : {}),
      source: { type: 'accounting.allocation', id },
      lines: [leg(from), leg(to)],
    },
    { reference, kind: 'allocation', documentType: 'accounting.allocation', documentId: id },
  );
  const [row] = await ctx.tx
    .insert(settlement)
    .values({
      id,
      organizationId: ctx.organizationId,
      partyId: to.partyId,
      fromAccount: from.address,
      toAccount: to.address,
      fromDocumentType: from.documentType,
      fromDocumentId: from.documentId,
      toDocumentType: to.documentType ?? '',
      toDocumentId: input.to.documentId,
      amount: input.amount,
      allocationDate: input.date,
      dimensions: { ...from.dimensions },
      reference,
      transactionId: posted.transactionId,
      actor: ctx.actor,
    })
    .returning();
  if (!row) throw new NotFound({ entity: 'accounting.allocation', id });
  await ctx.audit({
    action: 'accounting.allocation.created',
    entity: { type: 'accounting.allocation', id },
    data: { from: from.address, to: to.address, amount: input.amount.toString() },
  });
  await ctx.emit(allocationCreated, {
    allocationId: id,
    partyId: row.partyId,
    fromDocumentId: row.fromDocumentId,
    toDocumentId: row.toDocumentId,
    amount: row.amount.toString(),
    transactionId: row.transactionId,
  });
  return toOutput(row, false);
}

async function unallocateRow(
  ctx: ServiceContext,
  row: AllocationRow,
  given: string | undefined,
): Promise<AllocationOutput> {
  if ((await reversedSet(ctx, [row])).has(row.reference)) return toOutput(row, true);
  const date = await reversalDate(ctx, row.allocationDate, given);
  const result = await reverseEntry(ctx, {
    originalReference: row.reference,
    date,
    meta: {
      reference: `${row.reference}:reverse`,
      kind: 'allocation',
      documentType: 'accounting.allocation',
      documentId: row.id,
    },
  });
  await ctx.audit({
    action: 'accounting.allocation.reversed',
    entity: { type: 'accounting.allocation', id: row.id },
    data: { date, postedEntryId: result.postedEntryId },
  });
  await ctx.emit(allocationReversed, {
    allocationId: row.id,
    partyId: row.partyId,
    amount: row.amount.toString(),
    transactionId: result.transactionId,
  });
  return toOutput(row, true);
}

export async function reverseAllocationsOf(
  ctx: ServiceContext,
  documentId: string,
  date: string,
): Promise<void> {
  const rows = await ctx.tx
    .select()
    .from(settlement)
    .where(
      and(
        eq(settlement.organizationId, ctx.organizationId),
        or(eq(settlement.fromDocumentId, documentId), eq(settlement.toDocumentId, documentId)),
      ),
    );
  const reversed = await reversedSet(ctx, rows);
  for (const r of rows) {
    if (!reversed.has(r.reference)) {
      await unallocateRow(ctx, r, date < r.allocationDate ? r.allocationDate : date);
    }
  }
}

/**
 * Before a payment that left an unapplied (bare) balance is reversed: allocations that drew on that
 * bare balance after the payment store no document, so `reverseAllocationsOf` cannot find them.
 * Reverse them, newest first, until the bare balance can absorb the payment's reversal.
 */
export async function reverseBareAllocationsOf(
  ctx: ServiceContext,
  postReference: string,
  date: string,
): Promise<void> {
  const t = await ctx.plugin(ledgerRef).getTransactionByReference({
    book: 'gl',
    reference: postReference,
  });
  if (!t) return;
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  for (const entry of t.entries) {
    const parsed = parseAddress(entry.account);
    if (!parsed?.partyId || parsed.documentId) continue;
    const key = JSON.stringify(['accounting.partyAccount', ctx.organizationId, entry.account]);
    await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const direction = entry.amount > 0n ? 1n : -1n;
    const balance = await ctx
      .plugin(ledgerRef)
      .getBalance({ book: 'gl', account: entry.account, asset });
    let available = direction * (balance.posted - entry.amount);
    if (available >= 0n) continue;
    const later = await ctx.tx
      .select()
      .from(settlement)
      .where(
        and(
          eq(settlement.organizationId, ctx.organizationId),
          eq(settlement.fromAccount, entry.account),
          isNull(settlement.fromDocumentId),
          gte(settlement.createdAt, t.createdAt),
        ),
      )
      .orderBy(desc(settlement.createdAt), desc(settlement.id));
    const reversed = await reversedSet(ctx, later);
    for (const row of later) {
      if (available >= 0n) break;
      if (reversed.has(row.reference)) continue;
      await unallocateRow(ctx, row, date < row.allocationDate ? row.allocationDate : date);
      available += row.amount;
    }
  }
}

export const allocationServices = {
  allocate: defineService({
    input: AllocateInput,
    output: AllocationOutput,
    permission: 'accounting.allocation.write',
    kind: 'mutation',
    handler: (input, ctx) => allocateItems(ctx, input),
  }),

  unallocate: defineService({
    input: z.object({ allocationId: z.uuid(), date: IsoDate.optional() }),
    output: AllocationOutput,
    permission: 'accounting.allocation.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await findAllocation(ctx, input.allocationId);
      if (!row) throw new NotFound({ entity: 'accounting.allocation', id: input.allocationId });
      return unallocateRow(ctx, row, input.date);
    },
  }),

  listAllocations: defineService({
    input: z.object({
      documentId: z.uuid().optional(),
      partyId: z.uuid().optional(),
      limit: z.number().int().min(1).max(500).default(100),
      before: z.uuid().optional(),
    }),
    output: z.object({ items: z.array(AllocationOutput), next: z.string().nullable() }),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const where: (SQL | undefined)[] = [eq(settlement.organizationId, ctx.organizationId)];
      if (input.documentId) {
        where.push(
          or(
            eq(settlement.fromDocumentId, input.documentId),
            eq(settlement.toDocumentId, input.documentId),
          ),
        );
      }
      if (input.partyId) where.push(eq(settlement.partyId, input.partyId));
      if (input.before) where.push(lt(settlement.id, input.before));
      const rows = await ctx.tx
        .select()
        .from(settlement)
        .where(and(...where))
        .orderBy(desc(settlement.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const reversed = await reversedSet(ctx, page);
      return {
        items: page.map((r) => toOutput(r, reversed.has(r.reference))),
        next: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  }),
};
