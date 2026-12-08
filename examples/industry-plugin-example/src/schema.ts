// SPDX-License-Identifier: MIT
import { contact } from '@counterbook-examples/dummy-core/schema';
import { invoice } from 'counterbook/accounting/schema';
import { party } from 'counterbook/party/schema';
import { bigint, date, index, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const eventsAgency = pgSchema('events_agency');

export const booking = eventsAgency.table(
  'booking',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    invoiceId: uuid('invoice_id').references(() => invoice.id),
    title: text('title').notNull(),
    /**
     * The platform `branch` scope the booking belongs to. No foreign key:
     * platform is optional for the events agency.
     */
    branchId: uuid('branch_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('booking_organization_idx').on(t.organizationId),
    index('booking_branch_idx').on(t.organizationId, t.branchId),
  ],
);

export const clientProfile = eventsAgency.table('client_profile', {
  contactId: uuid('contact_id')
    .primaryKey()
    .references(() => contact.id),
  organizationId: text('organization_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A quote for a booking: `draft → submitted → accepted`. A submitted quote with a
 * `hold_reason` waits for approval before the client may accept it.
 */
export const quote = eventsAgency.table(
  'quote',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => booking.id),
    number: text('number'),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    documentDate: date('document_date').notNull(),
    status: text('status', { enum: ['draft', 'submitted', 'accepted', 'rejected'] })
      .notNull()
      .default('draft'),
    holdReason: text('hold_reason'),
    createdBy: jsonb('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('quote_booking_idx').on(t.organizationId, t.bookingId)],
);
