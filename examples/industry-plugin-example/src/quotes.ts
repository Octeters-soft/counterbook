// SPDX-License-Identifier: MIT
import {
  Conflict,
  defineError,
  defineEvent,
  defineService,
  extensionPoint,
  NotFound,
  uuidv7,
} from 'counterbook';
import type { ServiceContext } from 'counterbook';
import { accountingRef } from 'counterbook/accounting';
import type { SubmissionCheck, SubmissionSubject } from 'counterbook/accounting';
import { bigintAmount } from 'counterbook/money';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { booking, quote } from './schema.js';

export const QUOTE = 'events-agency.quote';

/**
 * Approval of quotes. It takes accounting's `SubmissionCheck`, so a check written
 * for accounting documents works here too; `documentType` is `events-agency.quote`.
 */
export const quoteChecksPoint = extensionPoint<SubmissionCheck>('events-agency.submissionChecks', {
  cardinality: 'many',
});

export const QuoteInvalid = defineError<{ quoteId: string; reason: string }>(
  'EVENTS_AGENCY_QUOTE_INVALID',
  { status: 409, message: 'Quote {quoteId} cannot be changed this way: {reason}.' },
);

export const quoteSubmitted = defineEvent({
  type: 'events-agency.quote.submitted',
  version: 1,
  schema: z.object({ quoteId: z.string(), bookingId: z.string(), held: z.boolean() }),
});
export const quoteAccepted = defineEvent({
  type: 'events-agency.quote.accepted',
  version: 1,
  schema: z.object({ quoteId: z.string(), bookingId: z.string(), amount: z.string() }),
});

export const Quote = z.object({
  id: z.string(),
  bookingId: z.string(),
  number: z.string().nullable(),
  amount: z.bigint(),
  currency: z.string(),
  documentDate: z.string(),
  status: z.enum(['draft', 'submitted', 'accepted', 'rejected']),
  holdReason: z.string().nullable(),
});
export type Quote = z.output<typeof Quote>;

type QuoteRow = typeof quote.$inferSelect;

function present(row: QuoteRow): Quote {
  return {
    id: row.id,
    bookingId: row.bookingId,
    number: row.number,
    amount: row.amount,
    currency: row.currency,
    documentDate: row.documentDate,
    status: row.status,
    holdReason: row.holdReason,
  };
}

async function load(ctx: ServiceContext, id: string, lock = true): Promise<QuoteRow> {
  const q = ctx.tx
    .select()
    .from(quote)
    .where(and(eq(quote.organizationId, ctx.organizationId), eq(quote.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: QUOTE, id });
  return row;
}

async function update(ctx: ServiceContext, id: string, set: Partial<QuoteRow>): Promise<Quote> {
  await ctx.tx
    .update(quote)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(quote.id, id));
  return present(await load(ctx, id, false));
}

async function partyOf(ctx: ServiceContext, bookingId: string): Promise<string> {
  const [found] = await ctx.tx
    .select({ partyId: booking.partyId })
    .from(booking)
    .where(and(eq(booking.organizationId, ctx.organizationId), eq(booking.id, bookingId)));
  if (!found) throw new NotFound({ entity: 'events-agency.booking', id: bookingId });
  return found.partyId;
}

/** Runs every check; the first hold wins, as in accounting and procurement. */
async function runChecks(
  ctx: ServiceContext,
  subject: SubmissionSubject,
): Promise<string | null | undefined> {
  for (const check of ctx.extensions(quoteChecksPoint)) {
    if (check.documentTypes && !check.documentTypes.includes(subject.documentType)) continue;
    const result = await check.check(ctx, subject);
    if (result.decision === 'hold') return result.reason ?? null;
  }
  return undefined;
}

export const quoteServices = {
  createQuote: defineService({
    input: z.object({
      id: z.uuid().optional(),
      bookingId: z.uuid(),
      amount: bigintAmount().refine((v) => v > 0n, 'Must be positive'),
      documentDate: z.iso.date(),
    }),
    output: Quote,
    permission: 'events-agency.quote.write',
    kind: 'mutation',
    async handler(input, ctx) {
      await partyOf(ctx, input.bookingId);
      if (input.id) {
        // A retry with the same id and content returns the quote.
        const [done] = await ctx.tx.select().from(quote).where(eq(quote.id, input.id));
        if (done) {
          const same =
            done.organizationId === ctx.organizationId &&
            done.bookingId === input.bookingId &&
            done.amount === input.amount &&
            done.documentDate === input.documentDate;
          if (!same) throw new Conflict({ reason: 'quote id' });
          return present(done);
        }
      }
      const settings = await ctx.plugin(accountingRef).getSettings({});
      const row = {
        id: input.id ?? uuidv7(),
        organizationId: ctx.organizationId,
        bookingId: input.bookingId,
        amount: input.amount,
        currency: settings.functionalCurrency,
        documentDate: input.documentDate,
        createdBy: ctx.actor,
      };
      await ctx.tx.insert(quote).values(row);
      return present(await load(ctx, row.id, false));
    },
  }),

  submitQuote: defineService({
    input: z.object({ id: z.uuid() }),
    output: Quote,
    permission: 'events-agency.quote.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await load(ctx, input.id);
      if (row.status !== 'draft') {
        if (row.status === 'submitted' || row.status === 'accepted') return present(row);
        throw new QuoteInvalid({ quoteId: row.id, reason: `status:${row.status}` });
      }
      const number = row.number ?? (await ctx.numbering.next(QUOTE));
      const held = await runChecks(ctx, {
        documentType: QUOTE,
        documentId: row.id,
        number,
        amount: row.amount,
        currency: row.currency,
        partyId: await partyOf(ctx, row.bookingId),
        dimensions: { booking: row.bookingId },
        postingDate: row.documentDate,
        createdBy: row.createdBy,
      });
      const holdReason = held === undefined ? null : (held ?? 'held');
      await ctx.audit({
        action: 'events-agency.quote.submitted',
        entity: { type: QUOTE, id: row.id },
        data: holdReason ? { holdReason } : {},
      });
      await ctx.emit(quoteSubmitted, {
        quoteId: row.id,
        bookingId: row.bookingId,
        held: holdReason !== null,
      });
      return update(ctx, row.id, { status: 'submitted', number, holdReason });
    },
  }),

  resumeQuote: defineService({
    input: z.object({
      id: z.uuid(),
      decision: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: Quote,
    permission: 'events-agency.quote.approve',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await load(ctx, input.id);
      if (row.status !== 'submitted' || row.holdReason === null) {
        throw new QuoteInvalid({ quoteId: row.id, reason: 'not_held' });
      }
      await ctx.audit({
        action: `events-agency.quote.${input.decision}`,
        entity: { type: QUOTE, id: row.id },
        data: { holdReason: row.holdReason },
      });
      return input.decision === 'approved'
        ? update(ctx, row.id, { holdReason: null })
        : update(ctx, row.id, { status: 'rejected', holdReason: input.reason ?? row.holdReason });
    },
  }),

  acceptQuote: defineService({
    input: z.object({ id: z.uuid() }),
    output: Quote,
    permission: 'events-agency.quote.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await load(ctx, input.id);
      if (row.status === 'accepted') return present(row);
      if (row.status !== 'submitted') {
        throw new QuoteInvalid({ quoteId: row.id, reason: `status:${row.status}` });
      }
      if (row.holdReason !== null) throw new QuoteInvalid({ quoteId: row.id, reason: 'held' });
      await ctx.audit({
        action: 'events-agency.quote.accepted',
        entity: { type: QUOTE, id: row.id },
      });
      await ctx.emit(quoteAccepted, {
        quoteId: row.id,
        bookingId: row.bookingId,
        amount: row.amount.toString(),
      });
      return update(ctx, row.id, { status: 'accepted' });
    },
  }),

  getQuote: defineService({
    input: z.object({ id: z.uuid() }),
    output: Quote,
    permission: 'events-agency.booking.read',
    kind: 'query',
    handler: async (input, ctx) => present(await load(ctx, input.id, false)),
  }),
};
