// SPDX-License-Identifier: MIT
import {
  Conflict,
  contribute,
  defineError,
  defineEvent,
  defineListener,
  definePlugin,
  defineNumberingSeries,
  defineService,
  eventTransportsPoint,
  extensionField,
  NotFound,
  uuidv7,
} from 'counterbook';
import type { EmittedEvent, EventTransport } from 'counterbook';
import { contactCreated, contactValidators, dummyRef } from '@counterbook-examples/dummy-core';
import {
  accountingRef,
  AnyDocumentOutput,
  definePostingRule,
  dimensionsPoint,
  mappingKeysPoint,
  postingRulesPoint,
  submissionChecksPoint,
} from 'counterbook/accounting';
import { postingGuardsPoint } from 'counterbook/ledger';
import { itemTypesPoint } from 'counterbook/item';
import { issuePurposesPoint } from 'counterbook/inventory';
import { partyRef, rolesPoint } from 'counterbook/party';
import { reachableScopes, requireScope } from 'counterbook/platform';
import { bigintAmount } from 'counterbook/money';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { quoteAccepted, quoteServices, quoteChecksPoint, quoteSubmitted } from './quotes.js';
import { booking, clientProfile, quote } from './schema.js';
import { eventsAgencyEndpoints } from './endpoints.js';

export { booking, clientProfile, eventsAgency as eventsAgencySchema, quote } from './schema.js';
export { eventsAgencyApprovables } from './approvables.js';
export {
  Quote,
  QUOTE,
  QuoteInvalid,
  quoteAccepted,
  quoteChecksPoint,
  quoteSubmitted,
} from './quotes.js';

export const EmailRequired = defineError('EVENTS_AGENCY_EMAIL_REQUIRED', {
  status: 422,
  message: 'An email address is required.',
});

export const BookingPostingUnlinked = defineError<{ booking: string }>(
  'EVENTS_AGENCY_BOOKING_POSTING_UNLINKED',
  {
    status: 422,
    message:
      'Only postings from events-agency, inventory, procurement or accounting documents can carry booking {booking}.',
  },
);

export const BOOKING_SOURCE = 'events-agency.booking';

export const bookingMappingKeys = {
  revenue: 'events-agency.revenue',
  forfeitedDeposits: 'events-agency.forfeitedDeposits',
  costOfEvents: 'events-agency.costOfEvents',
} as const;

/** Issue purpose for stock used at an event: its cost goes to the booking. */
export const EVENT_ISSUE_PURPOSE = 'events-agency.event';

/** A tracked item type for supplies kept in stock for events. */
export const EVENT_SUPPLY_TYPE = 'eventSupply';

/** An event transport that keeps what it is given, for tests and demos. */
export interface MemoryTransport extends EventTransport {
  readonly events: EmittedEvent[];
}

export function memoryTransport(id = 'memory'): MemoryTransport {
  const events: EmittedEvent[] = [];
  return {
    id,
    events,
    deliver(event) {
      events.push(event);
      return Promise.resolve();
    },
  };
}

export const depositForfeited = defineEvent({
  type: 'events-agency.booking.depositForfeited',
  version: 1,
  schema: z.object({
    bookingId: z.string(),
    partyId: z.string(),
    receiptId: z.string(),
    amount: z.string(),
    date: z.string(),
  }),
});
export type DepositForfeited = z.output<typeof depositForfeited.schema>;

export const forfeitDepositRule = definePostingRule<DepositForfeited>({
  id: 'events-agency.forfeitDeposit',
  source: depositForfeited,
  reference: (p) => `${p.bookingId}:forfeit:${p.receiptId}`,
  build: (_ctx, p) =>
    Promise.resolve({
      postingDate: p.date,
      description: 'Booking deposit forfeited',
      dimensions: { booking: p.bookingId },
      source: { type: BOOKING_SOURCE, id: p.bookingId },
      lines: [
        {
          account: { mapping: 'advance.received' },
          amount: BigInt(p.amount),
          party: { id: p.partyId, openItem: { side: 'cr', documentId: p.receiptId } },
        },
        { account: { mapping: bookingMappingKeys.forfeitedDeposits }, amount: -BigInt(p.amount) },
      ],
    }),
});

export interface WelcomeMailer {
  send(event: EmittedEvent<{ id: string }>): Promise<void>;
}

export interface EventsAgencyOptions {
  readonly mailer?: WelcomeMailer;
  readonly holdInvoicesAbove?: bigint;
  /** Forwards every event after commit, for example to a message bus. */
  readonly transport?: EventTransport;
}

export const Booking = z.object({
  id: z.string(),
  contactId: z.string(),
  partyId: z.string(),
  invoiceId: z.string().nullable(),
  title: z.string(),
  branchId: z.string().nullable(),
});

const bookingColumns = {
  id: booking.id,
  contactId: booking.contactId,
  partyId: booking.partyId,
  invoiceId: booking.invoiceId,
  title: booking.title,
  branchId: booking.branchId,
};

export function eventsAgency(options: EventsAgencyOptions = {}) {
  const services = {
    ...quoteServices,
    createBooking: defineService({
      input: z.object({
        id: z.uuid().optional(),
        contactId: z.string(),
        partyId: z.uuid(),
        title: z.string().min(1),
        /** A platform `branch` scope; the caller must hold the permission there. */
        branchId: z.uuid().optional(),
      }),
      output: Booking,
      permission: 'events-agency.booking.create',
      kind: 'mutation',
      async handler(input, ctx) {
        if (input.id) {
          // A retry with the same id and content returns the booking.
          const [done] = await ctx.tx.select().from(booking).where(eq(booking.id, input.id));
          if (done) {
            const same =
              done.organizationId === ctx.organizationId &&
              done.contactId === input.contactId &&
              done.partyId === input.partyId &&
              done.title === input.title &&
              done.branchId === (input.branchId ?? null);
            if (!same) throw new Conflict({ reason: 'booking id' });
            return {
              id: done.id,
              contactId: done.contactId,
              partyId: done.partyId,
              title: done.title,
              invoiceId: done.invoiceId,
              branchId: done.branchId,
            };
          }
        }
        if (input.branchId) {
          await requireScope(ctx, 'events-agency.booking.create', input.branchId);
        }
        const found = await ctx.plugin(dummyRef).getContact({ id: input.contactId });
        if (!found) throw new NotFound({ entity: 'dummy.contact', id: input.contactId });
        const [client] = await ctx.plugin(partyRef).getMany({ partyIds: [input.partyId] });
        if (!client) throw new NotFound({ entity: 'party.party', id: input.partyId });
        const row = {
          id: input.id ?? uuidv7(),
          organizationId: ctx.organizationId,
          contactId: input.contactId,
          partyId: input.partyId,
          title: input.title,
          branchId: input.branchId ?? null,
        };
        await ctx.tx.insert(booking).values(row);
        return {
          id: row.id,
          contactId: row.contactId,
          partyId: row.partyId,
          title: row.title,
          invoiceId: null,
          branchId: row.branchId,
        };
      },
    }),
    listBookings: defineService({
      input: z.object({ contactId: z.string() }),
      output: z.array(Booking),
      permission: 'events-agency.booking.read',
      kind: 'query',
      async handler(input, ctx) {
        // A user who holds the permission only at some branches sees only those bookings.
        const reach = await reachableScopes(ctx, 'events-agency.booking.read');
        if (reach !== 'all' && reach.size === 0) return [];
        return ctx.tx
          .select(bookingColumns)
          .from(booking)
          .where(
            and(
              eq(booking.organizationId, ctx.organizationId),
              eq(booking.contactId, input.contactId),
              reach === 'all' ? undefined : inArray(booking.branchId, [...reach]),
            ),
          );
      },
    }),
    invoiceBooking: defineService({
      input: z.object({
        bookingId: z.uuid(),
        amount: bigintAmount().refine((v) => v > 0n, 'Must be positive'),
        effectiveDate: z.iso.date(),
      }),
      output: AnyDocumentOutput,
      permission: 'events-agency.booking.invoice',
      kind: 'mutation',
      async handler(input, ctx) {
        const [found] = await ctx.tx
          .select(bookingColumns)
          .from(booking)
          .where(
            and(eq(booking.organizationId, ctx.organizationId), eq(booking.id, input.bookingId)),
          )
          .for('update');
        if (!found) throw new NotFound({ entity: 'events-agency.booking', id: input.bookingId });
        const accounting = ctx.plugin(accountingRef);
        if (found.invoiceId) {
          return accounting.getDocument({
            documentType: 'accounting.salesInvoice',
            id: found.invoiceId,
          });
        }
        const settings = await accounting.getSettings({});
        const draft = await accounting.createSalesInvoice({
          partyId: found.partyId,
          documentDate: input.effectiveDate,
          currency: settings.functionalCurrency,
          description: found.title,
          dimensions: { booking: found.id },
          source: { type: BOOKING_SOURCE, id: found.id },
          lines: [
            {
              description: found.title,
              amount: input.amount,
              account: { mapping: bookingMappingKeys.revenue },
            },
          ],
        });
        await ctx.tx.update(booking).set({ invoiceId: draft.id }).where(eq(booking.id, found.id));
        return accounting.submitDocument({ documentType: 'accounting.salesInvoice', id: draft.id });
      },
    }),
    forfeitDeposit: defineService({
      input: z.object({
        bookingId: z.uuid(),
        receiptId: z.uuid(),
        amount: bigintAmount().refine((v) => v > 0n, 'Must be positive'),
        date: z.iso.date(),
      }),
      output: z.object({ ok: z.literal(true) }),
      permission: 'events-agency.booking.invoice',
      kind: 'mutation',
      async handler(input, ctx) {
        const [found] = await ctx.tx
          .select(bookingColumns)
          .from(booking)
          .where(
            and(eq(booking.organizationId, ctx.organizationId), eq(booking.id, input.bookingId)),
          );
        if (!found) throw new NotFound({ entity: 'events-agency.booking', id: input.bookingId });
        await ctx.emit(depositForfeited, {
          bookingId: found.id,
          partyId: found.partyId,
          receiptId: input.receiptId,
          amount: input.amount.toString(),
          date: input.date,
        });
        return { ok: true as const };
      },
    }),
    hasProfile: defineService({
      input: z.object({ contactId: z.string() }),
      output: z.boolean(),
      permission: 'events-agency.booking.read',
      kind: 'query',
      async handler(input, ctx) {
        const rows = await ctx.tx
          .select({ id: clientProfile.contactId })
          .from(clientProfile)
          .where(
            and(
              eq(clientProfile.contactId, input.contactId),
              eq(clientProfile.organizationId, ctx.organizationId),
            ),
          );
        return rows.length === 1;
      },
    }),
  };

  return definePlugin({
    id: 'events-agency',
    version: '0.1.0',
    dependsOn: {
      dummy: '^0.1.0',
      ledger: '>=0.0.0',
      party: '>=0.0.0',
      accounting: '>=0.0.0',
      item: '>=0.0.0',
      inventory: '>=0.0.0',
    },
    schema: { booking, clientProfile, quote },
    events: { depositForfeited, quoteSubmitted, quoteAccepted },
    extensions: { submissionChecks: quoteChecksPoint },
    numberingSeries: [
      defineNumberingSeries({
        id: 'events-agency.quote',
        defaultFormat: 'QT-{seq:5}',
        description: 'Event quotes',
      }),
    ],
    migrations: { folder: new URL('../migrations/', import.meta.url) },
    services,
    endpoints: eventsAgencyEndpoints,
    permissions: [
      { id: 'events-agency.booking.create' },
      { id: 'events-agency.booking.read' },
      { id: 'events-agency.booking.invoice' },
      { id: 'events-agency.quote.write' },
      { id: 'events-agency.quote.approve' },
    ],
    hooks: [
      {
        target: 'dummy.createContact',
        when: 'before',
        handler: (input) => {
          if (!(input as { email?: string }).email) throw new EmailRequired();
          return Promise.resolve(undefined);
        },
      },
    ],
    listeners: [
      defineListener({
        id: 'create-profile',
        event: contactCreated,
        mode: 'sync',
        async handler(event, ctx) {
          await ctx.tx
            .insert(clientProfile)
            .values({ contactId: event.payload.id, organizationId: event.organizationId });
        },
      }),
      defineListener({
        id: 'welcome-mail',
        event: contactCreated,
        mode: 'async',
        async handler(event) {
          await options.mailer?.send(event);
        },
      }),
    ],
    extensionFields: [
      extensionField({
        entity: 'dummy.contact',
        key: 'preferredVenue',
        schema: z.string().max(100).optional(),
      }),
    ],
    contributes: [
      contribute(itemTypesPoint, {
        id: 'eventKit',
        label: 'Event kit',
        tracked: false,
      }),
      contribute(itemTypesPoint, { id: EVENT_SUPPLY_TYPE, label: 'Event supply', tracked: true }),
      contribute(issuePurposesPoint, {
        id: EVENT_ISSUE_PURPOSE,
        requiredDimensions: ['booking'],
        // Each line's cost goes to the cost of events, on the booking it was used at.
        counterLines: (_ctx, issue) =>
          Promise.resolve(
            issue.lines.map((line) => ({
              account: { mapping: bookingMappingKeys.costOfEvents },
              amount: line.value,
              dimensions: line.dimensions,
            })),
          ),
      }),
      contribute(mappingKeysPoint, {
        key: bookingMappingKeys.costOfEvents,
        subtypes: ['costOfSales', 'expense'],
        description: 'Cost of stock used at events',
      }),
      ...(options.transport ? [contribute(eventTransportsPoint, options.transport)] : []),
      contribute(rolesPoint, {
        id: 'venue',
        description: 'A venue that hosts events',
        terms: z
          .object({ capacity: z.number().int().positive(), indoor: z.boolean().default(true) })
          .strict(),
      }),
      contribute(contactValidators, {
        validate: ({ name }) => (name.trim().length < 2 ? ['events-agency.name_too_short'] : []),
      }),
      contribute(postingRulesPoint, forfeitDepositRule),
      contribute(mappingKeysPoint, {
        key: bookingMappingKeys.revenue,
        subtypes: ['income'],
        description: 'Revenue from events',
      }),
      contribute(mappingKeysPoint, {
        key: bookingMappingKeys.forfeitedDeposits,
        subtypes: ['otherIncome'],
        description: 'Booking deposits kept when a client cancels',
      }),
      contribute(submissionChecksPoint, {
        id: 'events-agency.large-booking-invoice',
        documentTypes: ['accounting.salesInvoice'],
        check: (_ctx, subject) =>
          Promise.resolve(
            options.holdInvoicesAbove !== undefined &&
              subject.dimensions.booking !== undefined &&
              subject.amount > options.holdInvoicesAbove
              ? { decision: 'hold' as const, reason: 'events-agency.large_booking_invoice' }
              : { decision: 'proceed' as const },
          ),
      }),
      contribute(dimensionsPoint, {
        key: 'booking',
        label: 'events-agency.booking',
        async validate(ctx, values) {
          const found = await ctx.tx
            .select({ id: booking.id })
            .from(booking)
            .where(
              and(
                eq(booking.organizationId, ctx.organizationId),
                inArray(
                  booking.id,
                  values.filter((v) => z.uuid().safeParse(v).success),
                ),
              ),
            );
          const known = new Set(found.map((r) => r.id));
          return values.filter((v) => !known.has(v));
        },
      }),
      contribute(postingGuardsPoint, {
        id: 'events-agency.booking-link',
        books: ['gl'],
        check: (_ctx, proposal) => {
          if (proposal.kind === 'reverse') return Promise.resolve();
          const { sourceType, documentType } = proposal.metadata;
          for (const entry of [...proposal.posted, ...proposal.pending]) {
            const bookingId = entry.dimensions.booking;
            if (bookingId === undefined) continue;
            // Stock issued to a booking, and supplies bought for it, are costs of it too.
            const linked =
              (typeof sourceType === 'string' &&
                (sourceType.startsWith('events-agency.') ||
                  sourceType.startsWith('inventory.') ||
                  sourceType.startsWith('procurement.'))) ||
              (typeof documentType === 'string' && documentType.startsWith('accounting.'));
            if (!linked) return Promise.reject(new BookingPostingUnlinked({ booking: bookingId }));
          }
          return Promise.resolve();
        },
      }),
    ],
  });
}
