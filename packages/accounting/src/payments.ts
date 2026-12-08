// SPDX-License-Identifier: MIT
import { canonicalJson, Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { postable, resolveAccount } from './accounts.js';
import { reverseAllocationsOf, reverseBareAllocationsOf } from './allocations.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { assertDimensions } from './dimensions.js';
import { postReference, requireWrite } from './lifecycle.js';
import type { Lifecycle } from './lifecycle.js';
import {
  accountAddress,
  AccountingAllocationInvalid,
  AccountingInvalidState,
  AccountingOverAllocation,
  AccountingSubtypeNotAllowed,
  AccountRefInput,
  Amount,
  CurrencyNotSupported,
  Dimensions,
  IsoDate,
} from './model.js';
import type { JournalDraft, JournalDraftLine, SubmissionSubject } from './model.js';
import { postDraft, resolveDraft, reverseEntry } from './posting.js';
import {
  bankAccount,
  cheque,
  chequeHistory,
  DOCUMENT_STATUSES,
  payment,
  PAYMENT_KINDS,
  PAYMENT_METHODS,
  PAYMENT_PURPOSES,
  paymentAllocation,
  paymentWithholdingLine,
} from './schema.js';
import { calculateWithholding, taxParty } from './tax.js';
import {
  invalid,
  balanceSideOf,
  loadParty,
  partyAccountFor,
  sign,
  tradeRows,
  tradeTotals,
} from './trade.js';
import type { TradeRow } from './trade.js';

export type PaymentKind = (typeof PAYMENT_KINDS)[number];
export type PaymentRow = typeof payment.$inferSelect;
type AllocationRow = typeof paymentAllocation.$inferSelect;
type WithholdingRow = typeof paymentWithholdingLine.$inferSelect;

export const PAYMENT_DOCUMENT_TYPES = PAYMENT_KINDS.map((k) => `accounting.${k}` as const);

export const DEFAULT_PAYMENT_FORMATS: Record<PaymentKind, string> = {
  receipt: 'RV-{FY}-{seq:5}',
  payment: 'PV-{FY}-{seq:5}',
};

export function isPaymentKind(kind: string): kind is PaymentKind {
  return (PAYMENT_KINDS as readonly string[]).includes(kind);
}

const NonNegative = Amount.refine((v) => v >= 0n, 'Must not be negative');

export const PaymentFields = z.object({
  direction: z.enum(['in', 'out']),
  partyId: z.uuid(),
  partyRole: z.string().min(1).max(64).optional(),
  method: z.enum(PAYMENT_METHODS),
  account: AccountRefInput,
  amount: NonNegative,
  postingDate: IsoDate,
  currency: z.string().regex(/^[A-Z]{3}$/),
  description: z.string().max(2000).optional(),
  externalReference: z.string().max(200).optional(),
  dimensions: Dimensions.optional(),
  purpose: z.enum(PAYMENT_PURPOSES).optional(),
  remainderAccount: AccountRefInput.optional(),
  chequeNumber: z.string().min(1).max(64).optional(),
  chequeDate: IsoDate.optional(),
  allocations: z
    .array(
      z.object({ documentId: z.uuid(), amount: NonNegative, writeOff: NonNegative.optional() }),
    )
    .max(200)
    .optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});
type PaymentInput = z.output<typeof PaymentFields>;
export const UpdatePaymentFields = PaymentFields.partial();

export const PaymentOutput = z.object({
  documentType: z.string(),
  id: z.string(),
  kind: z.enum(PAYMENT_KINDS),
  direction: z.enum(['in', 'out']),
  number: z.string().nullable(),
  status: z.enum(DOCUMENT_STATUSES),
  partyId: z.string(),
  partyRole: z.string(),
  method: z.enum(PAYMENT_METHODS),
  purpose: z.enum(PAYMENT_PURPOSES),
  accountId: z.string(),
  cashOrBankAccountId: z.string(),
  remainderAccountId: z.string(),
  amount: z.bigint(),
  postingDate: z.string(),
  currency: z.string(),
  description: z.string().nullable(),
  externalReference: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  chequeNumber: z.string().nullable(),
  chequeDate: z.string().nullable(),
  chequeId: z.string().nullable(),
  holdReason: z.string().nullable(),
  reversalDate: z.string().nullable(),
  withholdingProviderId: z.string().nullable(),
  withholdingProviderVersion: z.string().nullable(),
  allocations: z.array(
    z.object({
      lineNo: z.number().int(),
      documentId: z.string(),
      amount: z.bigint(),
      writeOff: z.bigint(),
    }),
  ),
  withholdingLines: z.array(
    z.object({
      lineNo: z.number().int(),
      documentId: z.string().nullable(),
      code: z.string(),
      rate: z.string().nullable(),
      base: z.bigint().nullable(),
      amount: z.bigint(),
      accountId: z.string(),
    }),
  ),
  totals: z.object({
    allocated: z.bigint(),
    writtenOff: z.bigint(),
    withholding: z.bigint(),
    remainder: z.bigint(),
  }),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  createdAt: z.date(),
  updatedAt: z.date(),
  submittedAt: z.date().nullable(),
  postedAt: z.date().nullable(),
});
export type PaymentOutput = z.output<typeof PaymentOutput>;

export async function findPayment(
  ctx: ServiceContext,
  id: string,
): Promise<PaymentRow | undefined> {
  const [row] = await ctx.tx
    .select()
    .from(payment)
    .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, id)));
  return row;
}

interface Parts {
  readonly allocations: AllocationRow[];
  readonly withholding: WithholdingRow[];
}

async function loadParts(ctx: ServiceContext, id: string): Promise<Parts> {
  const allocations = await ctx.tx
    .select()
    .from(paymentAllocation)
    .where(eq(paymentAllocation.paymentId, id))
    .orderBy(asc(paymentAllocation.lineNo));
  const withholding = await ctx.tx
    .select()
    .from(paymentWithholdingLine)
    .where(eq(paymentWithholdingLine.paymentId, id))
    .orderBy(asc(paymentWithholdingLine.lineNo));
  return { allocations, withholding };
}

export async function paymentDraft(
  ctx: ServiceContext,
  row: PaymentRow,
): Promise<{ draft: JournalDraft; remainder: bigint }> {
  const parts = await loadParts(ctx, row.id);
  const docs = await tradeRows(
    ctx,
    parts.allocations.map((a) => a.documentId),
  );
  const dir = row.kind === 'receipt' ? 1n : -1n;
  const lines: JournalDraftLine[] = [];
  const push = (line: JournalDraftLine) => {
    if (line.amount !== 0n) lines.push(line);
  };
  let allocatedMoney = 0n;
  for (const a of parts.allocations) {
    const d = docs.get(a.documentId);
    if (!d) throw new NotFound({ entity: 'accounting.invoice', id: a.documentId });
    const item = balanceSideOf(d);
    const settle = -sign(item);
    push({
      account: { id: d.controlAccountId },
      amount: settle * (a.amount + a.writeOffAmount),
      party: { id: d.partyId, openItem: { side: item, documentId: d.id } },
      dimensions: d.dimensions,
    });
    if (a.writeOffAmount > 0n) {
      const target = await resolveAccount(
        ctx,
        { mapping: item === 'dr' ? 'writeOff.receivable' : 'writeOff.payable' },
        { dimensions: d.dimensions },
      );
      push({
        account: { id: target.id },
        amount: -settle * a.writeOffAmount,
        dimensions: d.dimensions,
        memo: 'write-off',
      });
    }
    const withheld = parts.withholding
      .filter((w) => w.documentId === d.id)
      .reduce((s, w) => s + w.amount, 0n);
    const share = a.amount - withheld;
    if (share < 0n)
      throw new AccountingAllocationInvalid({ reason: 'withholding_exceeds_allocation' });
    allocatedMoney += share;
    push({
      account: { id: row.cashOrBankAccountId },
      amount: dir * share,
      dimensions: d.dimensions,
    });
  }
  for (const w of parts.withholding) {
    push({
      account: { id: w.accountId },
      amount: dir * w.amount,
      dimensions: (w.documentId ? docs.get(w.documentId)?.dimensions : undefined) ?? row.dimensions,
      memo: w.code,
    });
  }
  const money = row.amount - allocatedMoney;
  if (money < 0n) throw new AccountingAllocationInvalid({ reason: 'exceeds_payment' });
  push({
    account: { id: row.cashOrBankAccountId },
    amount: dir * money,
    dimensions: row.dimensions,
  });
  const remainder =
    money + parts.withholding.filter((w) => !w.documentId).reduce((s, w) => s + w.amount, 0n);
  push({
    account: { id: row.remainderAccountId },
    amount: -dir * remainder,
    party:
      row.purpose === 'advance'
        ? {
            id: row.partyId,
            openItem: { side: row.kind === 'receipt' ? 'cr' : 'dr', documentId: row.id },
          }
        : { id: row.partyId },
    dimensions: row.dimensions,
  });
  return {
    remainder,
    draft: {
      postingDate: row.postingDate,
      ...(row.description ? { description: row.description } : {}),
      dimensions: row.dimensions,
      source: { type: `accounting.${row.kind}`, id: row.id },
      lines,
    },
  };
}

function hashContent(input: PaymentInput): string {
  return createHash('sha256')
    .update(canonicalJson({ ...input, customFields: input.customFields ?? {} }))
    .digest('hex');
}

async function savePayment(
  ctx: ServiceContext,
  id: string,
  input: PaymentInput,
  existing: PaymentRow | undefined,
): Promise<PaymentRow> {
  const s = await requireSettings(ctx);
  if (input.currency !== s.functionalCurrency) {
    throw new CurrencyNotSupported({ currency: input.currency, functional: s.functionalCurrency });
  }
  const kind: PaymentKind = input.direction === 'in' ? 'receipt' : 'payment';
  const role = input.partyRole ?? (input.direction === 'in' ? 'customer' : 'supplier');
  await loadParty(ctx, input.partyId, role);
  const header = input.dimensions ?? {};
  const given = await resolveAccount(ctx, input.account, { dimensions: header });
  postable(given);
  if (given.subtype !== 'bank' && given.subtype !== 'cash') {
    throw new AccountingSubtypeNotAllowed({
      subtype: given.subtype ?? '',
      reason: 'payment_account',
    });
  }
  const registered = input.method === 'cheque' ? await bankForAccount(ctx, given.id) : undefined;
  if (input.method === 'cheque' && registered && !input.chequeNumber) {
    throw invalid('chequeNumber', 'Required for a cheque drawn on a registered bank account');
  }
  const money =
    input.method === 'cheque' && !(registered && !registered.chequeClearing)
      ? await resolveAccount(
          ctx,
          { mapping: input.direction === 'in' ? 'cheque.inHand' : 'cheque.issued' },
          { dimensions: header },
        )
      : given;
  postable(money);
  const purpose = input.purpose ?? 'settlement';
  let remainderRef = input.remainderAccount;
  if (!remainderRef) {
    if (purpose === 'advance') {
      remainderRef = { mapping: input.direction === 'in' ? 'advance.received' : 'advance.paid' };
    } else if (role === 'customer' || role === 'supplier') {
      remainderRef = { mapping: role === 'customer' ? 'ar.default' : 'ap.default' };
    } else {
      throw invalid('remainderAccount', 'Required for this party role');
    }
  }
  const remainder = await partyAccountFor(ctx, remainderRef, input.partyId, role, header);
  const allocations = input.allocations ?? [];
  const docs = await tradeRows(
    ctx,
    allocations.map((a) => a.documentId),
  );
  const asset = functionalAsset(s);
  const seen = new Set<string>();
  for (const a of allocations) {
    const d = docs.get(a.documentId);
    if (!d || d.status !== 'posted' || d.partyId !== input.partyId) {
      throw new AccountingAllocationInvalid({ reason: 'not_an_open_item_of_this_party' });
    }
    if (seen.has(d.id)) throw new AccountingAllocationInvalid({ reason: 'duplicate_document' });
    seen.add(d.id);
    const item = balanceSideOf(d);
    if (item !== (input.direction === 'in' ? 'dr' : 'cr')) {
      throw new AccountingAllocationInvalid({ reason: 'side' });
    }
    const requested = a.amount + (a.writeOff ?? 0n);
    if (requested <= 0n) throw invalid('allocations', 'Allocate a positive amount');
    const address = accountAddress(d.controlAccountId, {
      id: d.partyId,
      openItem: { side: item, documentId: d.id },
    });
    const b = await ctx.plugin(ledgerRef).getBalance({ book: 'gl', account: address, asset });
    const outstanding = sign(item) * b.posted;
    if (requested > outstanding) {
      throw new AccountingOverAllocation({
        account: address,
        outstanding: outstanding.toString(),
        requested: requested.toString(),
      });
    }
  }
  const { customFields } = ctx.extensionFields.parse(
    'accounting.payment',
    input.customFields ?? {},
  );
  const values = {
    kind,
    partyId: input.partyId,
    partyRole: role,
    method: input.method,
    purpose,
    accountId: given.id,
    cashOrBankAccountId: money.id,
    remainderAccountId: remainder.id,
    amount: input.amount,
    postingDate: input.postingDate,
    currency: input.currency,
    description: input.description ?? null,
    externalReference: input.externalReference ?? null,
    dimensions: header,
    chequeNumber: input.chequeNumber ?? null,
    chequeDate: input.chequeDate ?? null,
    contentHash: hashContent(input),
    customFields,
  };
  if (existing) {
    if (existing.kind !== kind) throw invalid('direction', 'The direction of a payment is fixed');
    await ctx.tx.delete(paymentAllocation).where(eq(paymentAllocation.paymentId, id));
    await ctx.tx.delete(paymentWithholdingLine).where(eq(paymentWithholdingLine.paymentId, id));
    await ctx.tx
      .update(payment)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(payment.id, id));
  } else {
    await ctx.tx.insert(payment).values({
      id,
      organizationId: ctx.organizationId,
      createdBy: ctx.actor,
      ...values,
    });
  }
  if (allocations.length) {
    await ctx.tx.insert(paymentAllocation).values(
      allocations.map((a, i) => ({
        paymentId: id,
        lineNo: i + 1,
        organizationId: ctx.organizationId,
        documentId: a.documentId,
        amount: a.amount,
        writeOffAmount: a.writeOff ?? 0n,
      })),
    );
  }
  await withhold(ctx, id, kind, input, [...docs.values()]);
  const row = await findPayment(ctx, id);
  if (!row) throw new NotFound({ entity: `accounting.${kind}`, id });
  await validatePayment(ctx, row);
  return row;
}

async function withhold(
  ctx: ServiceContext,
  id: string,
  kind: PaymentKind,
  input: PaymentInput,
  docs: readonly TradeRow[],
): Promise<void> {
  const s = await requireSettings(ctx);
  const providerId = s.withholdingProviderId;
  if (!providerId) {
    await ctx.tx
      .update(payment)
      .set({
        withholdingProviderId: null,
        withholdingProviderVersion: null,
        withholdingProviderResponse: null,
      })
      .where(eq(payment.id, id));
    return;
  }
  const byId = new Map(docs.map((d) => [d.id, d]));
  const allocations = [];
  for (const a of input.allocations ?? []) {
    const d = byId.get(a.documentId);
    if (!d) continue;
    const totals = await tradeTotals(ctx, d);
    allocations.push({
      documentId: d.id,
      kind: d.kind,
      documentDate: d.documentDate,
      net: totals.net,
      tax: totals.tax,
      gross: totals.gross,
      amount: a.amount,
    });
  }
  const result = await calculateWithholding(ctx, providerId, {
    stage: 'payment',
    side: kind === 'receipt' ? 'sales' : 'purchase',
    kind,
    postingDate: input.postingDate,
    currency: input.currency,
    precision: s.currencyPrecision,
    party: await taxParty(ctx, input.partyId),
    amount: input.amount,
    allocations,
  });
  const rows: (typeof paymentWithholdingLine.$inferInsert)[] = [];
  for (const w of result.lines) {
    const dims = (w.documentId ? byId.get(w.documentId)?.dimensions : undefined) ?? {
      ...input.dimensions,
    };
    const acc = await resolveAccount(ctx, w.account, { dimensions: dims });
    rows.push({
      paymentId: id,
      lineNo: rows.length + 1,
      organizationId: ctx.organizationId,
      documentId: w.documentId ?? null,
      code: w.code,
      rate: w.rate,
      base: w.base,
      amount: w.amount,
      accountId: acc.id,
    });
  }
  if (rows.length) await ctx.tx.insert(paymentWithholdingLine).values(rows);
  await ctx.tx
    .update(payment)
    .set({
      withholdingProviderId: providerId,
      withholdingProviderVersion: result.providerVersion,
      withholdingProviderResponse: JSON.parse(canonicalJson(result)),
    })
    .where(eq(payment.id, id));
}

async function validatePayment(ctx: ServiceContext, row: PaymentRow): Promise<void> {
  const { draft } = await paymentDraft(ctx, row);
  const lines = await resolveDraft(ctx, draft);
  await assertDimensions(
    ctx,
    lines.map((l) => ({ accountId: l.account.id, dimensions: l.dimensions })),
  );
}

export async function toPaymentOutput(
  ctx: ServiceContext,
  row: PaymentRow,
): Promise<PaymentOutput> {
  const parts = await loadParts(ctx, row.id);
  const allocated = parts.allocations.reduce((s, a) => s + a.amount, 0n);
  const writtenOff = parts.allocations.reduce((s, a) => s + a.writeOffAmount, 0n);
  const withholding = parts.withholding.reduce((s, w) => s + w.amount, 0n);
  return {
    documentType: `accounting.${row.kind}`,
    id: row.id,
    kind: row.kind,
    direction: row.kind === 'receipt' ? 'in' : 'out',
    number: row.number,
    status: row.status,
    partyId: row.partyId,
    partyRole: row.partyRole,
    method: row.method,
    purpose: row.purpose,
    accountId: row.accountId,
    cashOrBankAccountId: row.cashOrBankAccountId,
    remainderAccountId: row.remainderAccountId,
    amount: row.amount,
    postingDate: row.postingDate,
    currency: row.currency,
    description: row.description,
    externalReference: row.externalReference,
    dimensions: row.dimensions,
    chequeNumber: row.chequeNumber,
    chequeDate: row.chequeDate,
    chequeId: row.chequeId,
    holdReason: row.holdReason,
    reversalDate: row.reversalDate,
    withholdingProviderId: row.withholdingProviderId,
    withholdingProviderVersion: row.withholdingProviderVersion,
    allocations: parts.allocations.map((a) => ({
      lineNo: a.lineNo,
      documentId: a.documentId,
      amount: a.amount,
      writeOff: a.writeOffAmount,
    })),
    withholdingLines: parts.withholding.map((w) => ({
      lineNo: w.lineNo,
      documentId: w.documentId,
      code: w.code,
      rate: w.rate,
      base: w.base,
      amount: w.amount,
      accountId: w.accountId,
    })),
    totals: {
      allocated,
      writtenOff,
      withholding,
      remainder: row.amount + withholding - allocated,
    },
    customFields: row.customFields,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    submittedAt: row.submittedAt,
    postedAt: row.postedAt,
  };
}

async function bankForAccount(ctx: ServiceContext, accountId: string) {
  const [row] = await ctx.tx
    .select()
    .from(bankAccount)
    .where(
      and(eq(bankAccount.organizationId, ctx.organizationId), eq(bankAccount.accountId, accountId)),
    );
  return row;
}

async function chequeHistoryRow(
  ctx: ServiceContext,
  chequeId: string,
  status: (typeof cheque.$inferSelect)['status'],
  eventDate: string,
  reference?: string,
) {
  await ctx.tx.insert(chequeHistory).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    chequeId,
    status,
    eventDate,
    reference: reference ?? null,
    note: null,
  });
}

async function ensureCheque(
  ctx: ServiceContext,
  row: PaymentRow,
  bankAccountId: string,
  status: 'pending' | 'issued' | 'received',
): Promise<void> {
  const date = row.chequeDate ?? row.postingDate;
  if (row.chequeId) {
    const [existing] = await ctx.tx
      .select()
      .from(cheque)
      .where(eq(cheque.id, row.chequeId))
      .for('update');
    if (existing?.status === 'pending' && status !== 'pending') {
      await ctx.tx
        .update(cheque)
        .set({ status, updatedAt: new Date() })
        .where(eq(cheque.id, existing.id));
      await chequeHistoryRow(ctx, existing.id, status, date, postReference(row));
    }
    return;
  }
  if (!row.chequeNumber) return;
  const id = uuidv7();
  await ctx.tx.insert(cheque).values({
    id,
    organizationId: ctx.organizationId,
    direction: row.kind === 'receipt' ? 'received' : 'issued',
    bankAccountId,
    number: row.chequeNumber,
    partyId: row.partyId,
    amount: row.amount,
    issueDate: row.postingDate,
    chequeDate: date,
    status,
    paymentId: row.id,
  });
  await ctx.tx.update(payment).set({ chequeId: id }).where(eq(payment.id, row.id));
  await chequeHistoryRow(
    ctx,
    id,
    status,
    date,
    status === 'pending' ? undefined : postReference(row),
  );
}

async function deferCheque(ctx: ServiceContext, row: PaymentRow): Promise<boolean> {
  if (row.method !== 'cheque' || !row.chequeDate || row.chequeDate <= row.postingDate) return false;
  const bank = await bankForAccount(ctx, row.accountId);
  if (!bank || bank.status !== 'active') return false;
  await ensureCheque(ctx, row, bank.id, 'pending');
  return true;
}

async function openCheque(ctx: ServiceContext, row: PaymentRow): Promise<void> {
  if (row.method !== 'cheque') return;
  const bank = await bankForAccount(ctx, row.accountId);
  if (!bank || bank.status !== 'active') return;
  await ensureCheque(ctx, row, bank.id, row.kind === 'receipt' ? 'received' : 'issued');
}

export async function releaseCheque(
  ctx: ServiceContext,
  row: PaymentRow,
  date: string,
): Promise<void> {
  if (!row.chequeId) return;
  const [c] = await ctx.tx.select().from(cheque).where(eq(cheque.id, row.chequeId)).for('update');
  if (!c || c.status === 'bounced' || c.status === 'cancelled' || c.status === 'returned') return;
  if (c.status === 'cleared') {
    const bank = c.bankAccountId
      ? (await ctx.tx.select().from(bankAccount).where(eq(bankAccount.id, c.bankAccountId)))[0]
      : undefined;
    if (bank?.chequeClearing) {
      await reverseEntry(ctx, {
        originalReference: `accounting:cheque:${c.id}:clear`,
        date,
        meta: {
          reference: `accounting:cheque:${c.id}:clear:reverse`,
          kind: 'cheque',
          documentType: 'accounting.cheque',
          documentId: c.id,
        },
      });
    }
  }
  const status = c.status === 'pending' ? 'cancelled' : 'bounced';
  await ctx.tx.update(cheque).set({ status, updatedAt: new Date() }).where(eq(cheque.id, c.id));
  await chequeHistoryRow(ctx, c.id, status, date);
}

export async function lockPayment(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<PaymentRow> {
  const kind = documentType.slice('accounting.'.length);
  const [row] = await ctx.tx
    .select()
    .from(payment)
    .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, id)))
    .for('update');
  if (!row || row.kind !== kind) throw new NotFound({ entity: documentType, id });
  return row;
}

export async function paymentLifecycle(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<Lifecycle<PaymentRow>> {
  const row = await lockPayment(ctx, documentType, id);
  return {
    documentType,
    row,
    async patch(values) {
      const [u] = await ctx.tx
        .update(payment)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(payment.id, row.id))
        .returning();
      if (!u) throw new NotFound({ entity: documentType, id });
      return u;
    },
    prepareSubmit: (current) => validatePayment(ctx, current),
    deferPost: (current) => deferCheque(ctx, current),
    subject: (current): Promise<SubmissionSubject> =>
      Promise.resolve({
        documentType,
        documentId: current.id,
        number: current.number,
        amount: current.amount,
        currency: current.currency,
        partyId: current.partyId,
        dimensions: current.dimensions,
        postingDate: current.postingDate,
        createdBy: current.createdBy,
      }),
    async post(current) {
      const { draft } = await paymentDraft(ctx, current);
      const posted = await postDraft(
        ctx,
        {
          ...draft,
          postingDate:
            current.chequeDate && current.chequeDate > current.postingDate
              ? current.chequeDate
              : draft.postingDate,
        },
        {
          reference: postReference(current),
          kind: current.kind,
          documentType,
          documentId: current.id,
          number: current.number,
        },
      );
      await openCheque(ctx, current);
      return posted;
    },
    async beforeReverse(current, date) {
      await reverseAllocationsOf(ctx, current.id, date);
      await reverseBareAllocationsOf(ctx, postReference(current), date);
      await releaseCheque(ctx, current, date);
    },
    output: (current) => toPaymentOutput(ctx, current),
  };
}

export async function updatePaymentDraft(
  ctx: ServiceContext,
  documentType: string,
  id: string,
  input: z.output<typeof UpdatePaymentFields>,
): Promise<PaymentOutput> {
  const row = await lockPayment(ctx, documentType, id);
  await requireWrite(ctx, 'accounting.payment.write');
  if (row.status !== 'draft') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'update' });
  }
  const parts = await loadParts(ctx, row.id);
  const merged: PaymentInput = {
    direction: row.kind === 'receipt' ? 'in' : 'out',
    partyId: row.partyId,
    partyRole: row.partyRole,
    method: row.method,
    account: { id: row.accountId },
    amount: row.amount,
    postingDate: row.postingDate,
    currency: row.currency,
    dimensions: row.dimensions,
    purpose: row.purpose,
    remainderAccount: { id: row.remainderAccountId },
    allocations: parts.allocations.map((a) => ({
      documentId: a.documentId,
      amount: a.amount,
      writeOff: a.writeOffAmount,
    })),
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.externalReference !== null ? { externalReference: row.externalReference } : {}),
    ...(row.chequeNumber !== null ? { chequeNumber: row.chequeNumber } : {}),
    ...(row.chequeDate !== null ? { chequeDate: row.chequeDate } : {}),
    customFields: row.customFields,
  };
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
  }
  if ((input.partyId || input.purpose) && !input.remainderAccount) {
    delete (merged as { remainderAccount?: unknown }).remainderAccount;
  }
  const saved = await savePayment(ctx, row.id, merged, row);
  await ctx.audit({
    action: 'accounting.document.updated',
    entity: { type: documentType, id: row.id },
  });
  return toPaymentOutput(ctx, saved);
}

export const paymentServices = {
  createPayment: defineService({
    input: PaymentFields.extend({ id: z.uuid().optional() }),
    output: PaymentOutput,
    permission: 'accounting.payment.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { id: givenId, ...fields } = input;
      if (givenId) {
        const existing = await findPayment(ctx, givenId);
        if (existing) {
          if (existing.contentHash === hashContent(fields)) return toPaymentOutput(ctx, existing);
          throw new Conflict({ reason: 'document id exists with other content' });
        }
      }
      const id = givenId ?? uuidv7();
      const row = await savePayment(ctx, id, fields, undefined);
      await ctx.audit({
        action: 'accounting.document.created',
        entity: { type: `accounting.${row.kind}`, id },
      });
      return toPaymentOutput(ctx, row);
    },
  }),
};
