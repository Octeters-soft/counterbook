// SPDX-License-Identifier: MIT
import { canonicalJson, Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, exists, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { accountsByIds, resolveAccount } from './accounts.js';
import { reverseAllocationsOf } from './allocations.js';
import { requireSettings } from './calendar.js';
import { assertDimensions } from './dimensions.js';
import { cancel, postReference, requireWrite, resume, reverse, submit } from './lifecycle.js';
import type { DocumentStatus, Lifecycle } from './lifecycle.js';
import {
  AccountingInvalidState,
  AccountingSubtypeNotAllowed,
  AccountRefInput,
  Amount,
  CurrencyNotSupported,
  Dimensions,
  IsoDate,
} from './model.js';
import type { JournalDraft, SubmissionSubject } from './model.js';
import {
  findPayment,
  isPaymentKind,
  PAYMENT_DOCUMENT_TYPES,
  PaymentOutput,
  paymentLifecycle,
  toPaymentOutput,
  UpdatePaymentFields,
  updatePaymentDraft,
} from './payments.js';
import type { PaymentKind } from './payments.js';
import { postDraft, resolveDraft } from './posting.js';
import {
  DOCUMENT_STATUSES,
  journal,
  JOURNAL_KINDS,
  journalLine,
  payment,
  invoice,
  invoiceLine,
} from './schema.js';
import {
  findTrade,
  isTradeKind,
  INVOICE_TYPES,
  TRADE_SPECS,
  InvoiceOutput,
  tradeLifecycle,
  toTradeOutput,
  UpdateTradeFields,
  updateTradeDraft,
} from './trade.js';
import type { TradeKind, TradeRow } from './trade.js';

export type JournalKind = (typeof JOURNAL_KINDS)[number];
type JournalRow = typeof journal.$inferSelect;
type LineRow = typeof journalLine.$inferSelect;

export const JOURNAL_DOCUMENT_TYPES = JOURNAL_KINDS.map((k) => `accounting.${k}` as const);
export const DOCUMENT_TYPES = [
  ...JOURNAL_DOCUMENT_TYPES,
  ...INVOICE_TYPES,
  ...PAYMENT_DOCUMENT_TYPES,
];
export const DocumentType = z.enum(DOCUMENT_TYPES);

export const DEFAULT_NUMBER_FORMATS: Record<JournalKind, string> = {
  journal: 'JV-{FY}-{seq:5}',
  contra: 'CV-{FY}-{seq:5}',
  adjustment: 'ADJ-{FY}-{seq:5}',
  pettyCash: 'PC-{FY}-{seq:5}',
};

function kindOf(documentType: string): JournalKind {
  const kind = documentType.slice('accounting.'.length) as JournalKind;
  if (!JOURNAL_KINDS.includes(kind)) throw new NotFound({ entity: documentType });
  return kind;
}

const LineInput = z
  .object({
    account: AccountRefInput,
    debit: Amount.optional(),
    credit: Amount.optional(),
    party: z.object({ id: z.uuid() }).optional(),
    dimensions: Dimensions.optional(),
    memo: z.string().max(500).optional(),
  })
  .refine(
    (l) =>
      (l.debit ?? 0n) >= 0n &&
      (l.credit ?? 0n) >= 0n &&
      (l.debit ?? 0n) > 0n !== (l.credit ?? 0n) > 0n,
    { error: 'Exactly one of debit or credit must be a positive amount', path: ['debit'] },
  );

const JournalFields = z.object({
  postingDate: IsoDate,
  currency: z.string().regex(/^[A-Z]{3}$/),
  description: z.string().max(2000).optional(),
  externalReference: z.string().max(200).optional(),
  dimensions: Dimensions.optional(),
  lines: z.array(LineInput).min(2).max(1000),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

export const CreateJournalInput = JournalFields.extend({
  id: z.uuid().optional(),
  kind: z.enum(JOURNAL_KINDS).default('journal'),
});
type JournalInput = z.output<typeof JournalFields>;

export const DocumentOutput = z.object({
  documentType: z.string(),
  id: z.string(),
  kind: z.enum(JOURNAL_KINDS),
  number: z.string().nullable(),
  status: z.enum(DOCUMENT_STATUSES),
  postingDate: z.string(),
  currency: z.string(),
  description: z.string().nullable(),
  externalReference: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  holdReason: z.string().nullable(),
  reversalDate: z.string().nullable(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      accountId: z.string(),
      accountCode: z.string(),
      partyId: z.string().nullable(),
      debit: z.bigint(),
      credit: z.bigint(),
      dimensions: z.record(z.string(), z.string()),
      memo: z.string().nullable(),
    }),
  ),
  totals: z.object({ debit: z.bigint(), credit: z.bigint() }),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  createdAt: z.date(),
  updatedAt: z.date(),
  submittedAt: z.date().nullable(),
  postedAt: z.date().nullable(),
});
export type DocumentOutput = z.output<typeof DocumentOutput>;

export const AnyDocumentOutput = z.union([DocumentOutput, InvoiceOutput, PaymentOutput]);
export type AnyDocumentOutput = z.output<typeof AnyDocumentOutput>;

const DocumentRef = z.object({ documentType: DocumentType, id: z.uuid() });

function hashContent(kind: string, input: JournalInput): string {
  return createHash('sha256')
    .update(canonicalJson({ kind, ...input, customFields: input.customFields ?? {} }))
    .digest('hex');
}

async function loadLines(ctx: ServiceContext, journalId: string): Promise<LineRow[]> {
  return ctx.tx
    .select()
    .from(journalLine)
    .where(eq(journalLine.journalId, journalId))
    .orderBy(asc(journalLine.lineNo));
}

async function toOutput(ctx: ServiceContext, row: JournalRow): Promise<DocumentOutput> {
  const lines = await loadLines(ctx, row.id);
  const accounts = await accountsByIds(ctx, [...new Set(lines.map((l) => l.accountId))]);
  return {
    documentType: `accounting.${row.kind}`,
    id: row.id,
    kind: row.kind,
    number: row.number,
    status: row.status,
    postingDate: row.postingDate,
    currency: row.currency,
    description: row.description,
    externalReference: row.externalReference,
    dimensions: row.dimensions,
    holdReason: row.holdReason,
    reversalDate: row.reversalDate,
    lines: lines.map((l) => ({
      lineNo: l.lineNo,
      accountId: l.accountId,
      accountCode: accounts.get(l.accountId)?.code ?? '',
      partyId: l.partyId,
      debit: l.debit,
      credit: l.credit,
      dimensions: l.dimensions,
      memo: l.memo,
    })),
    totals: {
      debit: lines.reduce((s, l) => s + l.debit, 0n),
      credit: lines.reduce((s, l) => s + l.credit, 0n),
    },
    customFields: row.customFields,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    submittedAt: row.submittedAt,
    postedAt: row.postedAt,
  };
}

async function lockJournal(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<JournalRow> {
  const kind = kindOf(documentType);
  const [row] = await ctx.tx
    .select()
    .from(journal)
    .where(
      and(
        eq(journal.organizationId, ctx.organizationId),
        eq(journal.id, id),
        eq(journal.kind, kind),
      ),
    )
    .for('update');
  if (!row) throw new NotFound({ entity: documentType, id });
  return row;
}

function draftOf(row: JournalRow, lines: readonly LineRow[]): JournalDraft {
  return {
    postingDate: row.postingDate,
    ...(row.description ? { description: row.description } : {}),
    dimensions: row.dimensions,
    source: { type: `accounting.${row.kind}`, id: row.id },
    lines: lines.map((l) => ({
      account: { id: l.accountId },
      amount: l.debit - l.credit,
      ...(l.partyId ? { party: { id: l.partyId } } : {}),
      dimensions: l.dimensions,
      ...(l.memo ? { memo: l.memo } : {}),
    })),
  };
}

async function validateJournal(
  ctx: ServiceContext,
  kind: JournalKind,
  input: JournalInput,
): Promise<{ accountId: string; line: z.output<typeof LineInput> }[]> {
  const s = await requireSettings(ctx);
  if (input.currency !== s.functionalCurrency) {
    throw new CurrencyNotSupported({ currency: input.currency, functional: s.functionalCurrency });
  }
  const header = input.dimensions ?? {};
  const resolved = [];
  for (const line of input.lines) {
    const row = await resolveAccount(ctx, line.account, {
      dimensions: { ...header, ...line.dimensions },
      partyId: line.party?.id,
    });
    if (kind === 'contra' && row.subtype !== 'bank' && row.subtype !== 'cash') {
      throw new AccountingSubtypeNotAllowed({ subtype: row.subtype ?? '', reason: 'contra' });
    }
    resolved.push({ accountId: row.id, line });
  }
  const lines = await resolveDraft(ctx, {
    postingDate: input.postingDate,
    dimensions: header,
    source: { type: `accounting.${kind}`, id: 'draft' },
    lines: resolved.map(({ accountId, line }) => ({
      account: { id: accountId },
      amount: (line.debit ?? 0n) - (line.credit ?? 0n),
      ...(line.party ? { party: line.party } : {}),
      ...(line.dimensions ? { dimensions: line.dimensions } : {}),
    })),
  });
  await assertDimensions(
    ctx,
    lines.map((l) => ({ accountId: l.account.id, dimensions: l.dimensions })),
  );
  return resolved;
}

async function writeLines(
  ctx: ServiceContext,
  journalId: string,
  lines: readonly { accountId: string; line: z.output<typeof LineInput> }[],
): Promise<void> {
  await ctx.tx.insert(journalLine).values(
    lines.map(({ accountId, line }, i) => ({
      journalId,
      lineNo: i + 1,
      organizationId: ctx.organizationId,
      accountId,
      partyId: line.party?.id ?? null,
      debit: line.debit ?? 0n,
      credit: line.credit ?? 0n,
      dimensions: line.dimensions ?? {},
      memo: line.memo ?? null,
    })),
  );
}

export async function createJournal(
  ctx: ServiceContext,
  input: z.output<typeof CreateJournalInput>,
): Promise<DocumentOutput> {
  const { id: givenId, kind, ...fields } = input;
  const contentHash = hashContent(kind, fields);
  if (givenId) {
    const [existing] = await ctx.tx
      .select()
      .from(journal)
      .where(and(eq(journal.organizationId, ctx.organizationId), eq(journal.id, givenId)));
    if (existing) {
      if (existing.contentHash === contentHash && existing.kind === kind) {
        return toOutput(ctx, existing);
      }
      throw new Conflict({ reason: 'document id exists with other content' });
    }
  }
  const lines = await validateJournal(ctx, kind, fields);
  const { customFields } = ctx.extensionFields.parse(
    'accounting.journal',
    fields.customFields ?? {},
  );
  const id = givenId ?? uuidv7();
  const [row] = await ctx.tx
    .insert(journal)
    .values({
      id,
      organizationId: ctx.organizationId,
      kind,
      postingDate: fields.postingDate,
      currency: fields.currency,
      description: fields.description ?? null,
      externalReference: fields.externalReference ?? null,
      dimensions: fields.dimensions ?? {},
      contentHash,
      createdBy: ctx.actor,
      customFields,
    })
    .returning();
  if (!row) throw new NotFound({ entity: `accounting.${kind}`, id });
  await writeLines(ctx, id, lines);
  await ctx.audit({
    action: 'accounting.document.created',
    entity: { type: `accounting.${kind}`, id },
  });
  return toOutput(ctx, row);
}

function subject(row: JournalRow, lines: readonly LineRow[]): SubmissionSubject {
  const parties = [...new Set(lines.flatMap((l) => (l.partyId ? [l.partyId] : [])))];
  return {
    documentType: `accounting.${row.kind}`,
    documentId: row.id,
    number: row.number,
    amount: lines.reduce((s, l) => s + l.debit, 0n),
    currency: row.currency,
    ...(parties.length === 1 && parties[0] ? { partyId: parties[0] } : {}),
    dimensions: row.dimensions,
    postingDate: row.postingDate,
    createdBy: row.createdBy,
  };
}

function inputOf(lines: readonly LineRow[]): z.output<typeof LineInput>[] {
  return lines.map((l) => ({
    account: { id: l.accountId },
    ...(l.debit > 0n ? { debit: l.debit } : { credit: l.credit }),
    ...(l.partyId ? { party: { id: l.partyId } } : {}),
    dimensions: l.dimensions,
    ...(l.memo ? { memo: l.memo } : {}),
  }));
}

async function journalLifecycle(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<Lifecycle<JournalRow>> {
  const row = await lockJournal(ctx, documentType, id);
  return {
    documentType,
    row,
    async patch(values) {
      const [u] = await ctx.tx
        .update(journal)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(journal.id, row.id))
        .returning();
      if (!u) throw new NotFound({ entity: documentType, id });
      return u;
    },
    async prepareSubmit(current) {
      const lines = await loadLines(ctx, current.id);
      await validateJournal(ctx, current.kind, {
        postingDate: current.postingDate,
        currency: current.currency,
        dimensions: current.dimensions,
        lines: inputOf(lines),
      });
    },
    subject: async (current) => subject(current, await loadLines(ctx, current.id)),
    post: async (current) =>
      postDraft(ctx, draftOf(current, await loadLines(ctx, current.id)), {
        reference: postReference(current),
        kind: current.kind,
        documentType,
        documentId: current.id,
        number: current.number,
      }),
    output: (current) => toOutput(ctx, current),
  };
}

async function updateJournalDraft(
  ctx: ServiceContext,
  documentType: string,
  id: string,
  input: z.output<typeof UpdateJournalFields>,
): Promise<DocumentOutput> {
  const row = await lockJournal(ctx, documentType, id);
  await requireWrite(ctx, 'accounting.journal.write');
  if (row.status !== 'draft') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'update' });
  }
  const current = await loadLines(ctx, row.id);
  const merged: JournalInput = {
    postingDate: input.postingDate ?? row.postingDate,
    currency: input.currency ?? row.currency,
    dimensions: input.dimensions ?? row.dimensions,
    lines: input.lines ?? inputOf(current),
    ...((input.description ?? row.description)
      ? { description: input.description ?? row.description ?? '' }
      : {}),
    ...((input.externalReference ?? row.externalReference)
      ? { externalReference: input.externalReference ?? row.externalReference ?? '' }
      : {}),
    ...(input.customFields ? { customFields: input.customFields } : {}),
  };
  const lines = await validateJournal(ctx, row.kind, merged);
  const customFields = input.customFields
    ? ctx.extensionFields.parse('accounting.journal', input.customFields).customFields
    : row.customFields;
  await ctx.tx.delete(journalLine).where(eq(journalLine.journalId, row.id));
  await writeLines(ctx, row.id, lines);
  const [updated] = await ctx.tx
    .update(journal)
    .set({
      postingDate: merged.postingDate,
      currency: merged.currency,
      description: merged.description ?? null,
      externalReference: merged.externalReference ?? null,
      dimensions: merged.dimensions ?? {},
      contentHash: hashContent(row.kind, { ...merged, customFields }),
      customFields,
      updatedAt: new Date(),
    })
    .where(eq(journal.id, row.id))
    .returning();
  await ctx.audit({
    action: 'accounting.document.updated',
    entity: { type: documentType, id: row.id },
  });
  return toOutput(ctx, updated ?? row);
}

type Family = 'journal' | 'trade' | 'payment';

function familyOf(documentType: string): Family {
  const kind = documentType.slice('accounting.'.length);
  if ((JOURNAL_KINDS as readonly string[]).includes(kind)) return 'journal';
  if (isTradeKind(kind)) return 'trade';
  if (isPaymentKind(kind)) return 'payment';
  throw new NotFound({ entity: documentType });
}

const WRITE_PERMISSION: Record<Family, (documentType: string) => string> = {
  journal: () => 'accounting.journal.write',
  trade: (t) => TRADE_SPECS[t.slice('accounting.'.length) as TradeKind].permission,
  payment: () => 'accounting.payment.write',
};

async function lifecycleOf(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<Lifecycle> {
  const family = familyOf(documentType);
  if (family === 'journal') {
    return await journalLifecycle(ctx, documentType, id);
  }
  if (family === 'trade') {
    const lc = await tradeLifecycle(ctx, documentType, id);
    return {
      ...lc,
      beforeReverse: (r: TradeRow, date: string) => reverseAllocationsOf(ctx, r.id, date),
    };
  }
  return await paymentLifecycle(ctx, documentType, id);
}

export async function submitDocument(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<AnyDocumentOutput> {
  return (await submit(ctx, await lifecycleOf(ctx, documentType, id))) as AnyDocumentOutput;
}

export async function submitJournal(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<DocumentOutput> {
  return (await submit(ctx, await journalLifecycle(ctx, documentType, id))) as DocumentOutput;
}

async function findDocument(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<AnyDocumentOutput> {
  const family = familyOf(documentType);
  const kind = documentType.slice('accounting.'.length);
  if (family === 'trade') {
    const row = await findTrade(ctx, id);
    if (!row || row.kind !== kind) throw new NotFound({ entity: documentType, id });
    return toTradeOutput(ctx, row);
  }
  if (family === 'payment') {
    const row = await findPayment(ctx, id);
    if (!row || row.kind !== kind) throw new NotFound({ entity: documentType, id });
    return toPaymentOutput(ctx, row);
  }
  const [row] = await ctx.tx
    .select()
    .from(journal)
    .where(and(eq(journal.organizationId, ctx.organizationId), eq(journal.id, id)));
  if (!row || row.kind !== kind) throw new NotFound({ entity: documentType, id });
  return toOutput(ctx, row);
}

const JournalRef = z.object({ documentType: z.enum(JOURNAL_DOCUMENT_TYPES), id: z.uuid() });
const TradeRef = z.object({ documentType: z.enum(INVOICE_TYPES), id: z.uuid() });
const PaymentRef = z.object({ documentType: z.enum(PAYMENT_DOCUMENT_TYPES), id: z.uuid() });
const UpdateJournalFields = JournalFields.partial();

const UpdateDraftInput = z.union([
  JournalRef.extend(UpdateJournalFields.shape),
  TradeRef.extend(UpdateTradeFields.shape),
  PaymentRef.extend(UpdatePaymentFields.shape),
]);

interface ListFilter {
  status?: DocumentStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  before?: string | undefined;
  partyId?: string | undefined;
  dimensions?: Record<string, string> | undefined;
  limit: number;
}

/**
 * A document matches a dimension filter when at least one line, merged over the document's
 * header dimensions (`{...header, ...line}`, as the lines post), holds every given entry.
 */
function lineDimensionsHold(
  ctx: ServiceContext,
  header: SQL,
  line: { table: PgTable; link: SQL; dimensions: SQL },
  filter: Record<string, string> | undefined,
): SQL | undefined {
  if (!filter || Object.keys(filter).length === 0) return undefined;
  return exists(
    ctx.tx
      .select({ one: sql`1` })
      .from(line.table)
      .where(
        and(line.link, sql`(${header} || ${line.dimensions}) @> ${JSON.stringify(filter)}::jsonb`),
      ),
  );
}

async function listJournals(ctx: ServiceContext, kinds: string[], f: ListFilter) {
  if (!kinds.length) return [];
  const where: (SQL | undefined)[] = [
    eq(journal.organizationId, ctx.organizationId),
    inArray(journal.kind, kinds as JournalKind[]),
  ];
  if (f.status) where.push(eq(journal.status, f.status));
  if (f.from) where.push(gte(journal.postingDate, f.from));
  if (f.to) where.push(lte(journal.postingDate, f.to));
  if (f.before) where.push(lt(journal.id, f.before));
  where.push(
    lineDimensionsHold(
      ctx,
      sql`${journal.dimensions}`,
      {
        table: journalLine,
        link: eq(journalLine.journalId, journal.id),
        dimensions: sql`${journalLine.dimensions}`,
      },
      f.dimensions,
    ),
  );
  if (f.partyId) {
    where.push(
      inArray(
        journal.id,
        ctx.tx
          .select({ id: journalLine.journalId })
          .from(journalLine)
          .where(
            and(
              eq(journalLine.organizationId, ctx.organizationId),
              eq(journalLine.partyId, f.partyId),
            ),
          ),
      ),
    );
  }
  return ctx.tx
    .select()
    .from(journal)
    .where(and(...where))
    .orderBy(desc(journal.id))
    .limit(f.limit + 1);
}

async function listTrades(ctx: ServiceContext, kinds: string[], f: ListFilter) {
  if (!kinds.length) return [];
  const t = invoice;
  const where: (SQL | undefined)[] = [
    eq(t.organizationId, ctx.organizationId),
    inArray(t.kind, kinds as TradeKind[]),
  ];
  if (f.status) where.push(eq(t.status, f.status));
  if (f.from) where.push(gte(t.postingDate, f.from));
  if (f.to) where.push(lte(t.postingDate, f.to));
  if (f.before) where.push(lt(t.id, f.before));
  if (f.partyId) where.push(eq(t.partyId, f.partyId));
  where.push(
    lineDimensionsHold(
      ctx,
      sql`${t.dimensions}`,
      {
        table: invoiceLine,
        link: eq(invoiceLine.documentId, t.id),
        dimensions: sql`${invoiceLine.dimensions}`,
      },
      f.dimensions,
    ),
  );
  return ctx.tx
    .select()
    .from(t)
    .where(and(...where))
    .orderBy(desc(t.id))
    .limit(f.limit + 1);
}

async function listPayments(ctx: ServiceContext, kinds: string[], f: ListFilter) {
  if (!kinds.length) return [];
  const p = payment;
  const where: (SQL | undefined)[] = [
    eq(p.organizationId, ctx.organizationId),
    inArray(p.kind, kinds as PaymentKind[]),
  ];
  if (f.status) where.push(eq(p.status, f.status));
  if (f.from) where.push(gte(p.postingDate, f.from));
  if (f.to) where.push(lte(p.postingDate, f.to));
  if (f.before) where.push(lt(p.id, f.before));
  if (f.partyId) where.push(eq(p.partyId, f.partyId));
  // A payment carries its dimensions on the header only.
  if (f.dimensions && Object.keys(f.dimensions).length > 0) {
    where.push(sql`${p.dimensions} @> ${JSON.stringify(f.dimensions)}::jsonb`);
  }
  return ctx.tx
    .select()
    .from(p)
    .where(and(...where))
    .orderBy(desc(p.id))
    .limit(f.limit + 1);
}

export const documentServices = {
  createJournal: defineService({
    input: CreateJournalInput,
    output: DocumentOutput,
    permission: 'accounting.journal.write',
    kind: 'mutation',
    handler: (input, ctx) => createJournal(ctx, input),
  }),

  updateDraft: defineService({
    input: UpdateDraftInput,
    output: AnyDocumentOutput,
    permission: 'accounting.read',
    kind: 'mutation',
    async handler(input, ctx): Promise<AnyDocumentOutput> {
      const { documentType, id, ...fields } = input;
      const family = familyOf(documentType);
      if (family === 'trade') {
        return updateTradeDraft(ctx, documentType, id, fields);
      }
      if (family === 'payment') {
        return updatePaymentDraft(ctx, documentType, id, fields);
      }
      return updateJournalDraft(ctx, documentType, id, fields);
    },
  }),

  submitDocument: defineService({
    input: DocumentRef,
    output: AnyDocumentOutput,
    permission: 'accounting.document.submit',
    kind: 'mutation',
    handler: (input, ctx) => submitDocument(ctx, input.documentType, input.id),
  }),

  resumeSubmission: defineService({
    input: DocumentRef.extend({
      outcome: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: AnyDocumentOutput,
    permission: 'accounting.document.resume',
    kind: 'mutation',
    handler: async (input, ctx) =>
      (await resume(
        ctx,
        await lifecycleOf(ctx, input.documentType, input.id),
        input.outcome,
        input.reason,
      )) as AnyDocumentOutput,
  }),

  cancelDocument: defineService({
    input: DocumentRef.extend({ reason: z.string().max(500).optional() }),
    output: AnyDocumentOutput,
    permission: 'accounting.read',
    kind: 'mutation',
    async handler(input, ctx) {
      const lc = await lifecycleOf(ctx, input.documentType, input.id);
      await requireWrite(ctx, WRITE_PERMISSION[familyOf(input.documentType)](input.documentType));
      return (await cancel(ctx, lc, input.reason)) as AnyDocumentOutput;
    },
  }),

  reverseDocument: defineService({
    input: DocumentRef.extend({ date: IsoDate.optional() }),
    output: AnyDocumentOutput,
    permission: 'accounting.document.reverse',
    kind: 'mutation',
    handler: async (input, ctx) =>
      (await reverse(
        ctx,
        await lifecycleOf(ctx, input.documentType, input.id),
        input.date,
      )) as AnyDocumentOutput,
  }),

  postAdjustment: defineService({
    input: JournalFields.extend({ id: z.uuid().optional() }),
    output: DocumentOutput,
    permission: 'accounting.period.adjust',
    kind: 'mutation',
    async handler(input, ctx) {
      const draft = await createJournal(ctx, { ...input, kind: 'adjustment' });
      return submitJournal(ctx, draft.documentType, draft.id);
    },
  }),

  getDocument: defineService({
    input: DocumentRef,
    output: AnyDocumentOutput,
    permission: 'accounting.read',
    kind: 'query',
    handler: (input, ctx) => findDocument(ctx, input.documentType, input.id),
  }),

  listDocuments: defineService({
    input: z.object({
      documentTypes: z.array(DocumentType).optional(),
      status: z.enum(DOCUMENT_STATUSES).optional(),
      partyId: z.uuid().optional(),
      dimensions: Dimensions.optional(),
      from: IsoDate.optional(),
      to: IsoDate.optional(),
      limit: z.number().int().min(1).max(200).default(50),
      before: z.uuid().optional(),
    }),
    output: z.object({ items: z.array(AnyDocumentOutput), next: z.string().nullable() }),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const types = input.documentTypes?.length ? input.documentTypes : DOCUMENT_TYPES;
      const kinds = (f: Family) =>
        types.filter((t) => familyOf(t) === f).map((t) => t.slice('accounting.'.length));
      const filter: ListFilter = {
        status: input.status,
        from: input.from,
        to: input.to,
        before: input.before,
        partyId: input.partyId,
        dimensions: input.dimensions,
        limit: input.limit,
      };
      const rows: { id: string; load: () => Promise<AnyDocumentOutput> }[] = [];
      for (const r of await listJournals(ctx, kinds('journal'), filter)) {
        rows.push({ id: r.id, load: () => toOutput(ctx, r) });
      }
      for (const r of await listTrades(ctx, kinds('trade'), filter)) {
        rows.push({ id: r.id, load: () => toTradeOutput(ctx, r) });
      }
      for (const r of await listPayments(ctx, kinds('payment'), filter)) {
        rows.push({ id: r.id, load: () => toPaymentOutput(ctx, r) });
      }
      rows.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      const items: AnyDocumentOutput[] = [];
      for (const r of rows.slice(0, input.limit)) items.push(await r.load());
      return { items, next: rows.length > input.limit ? (items.at(-1)?.id ?? null) : null };
    },
  }),
};
