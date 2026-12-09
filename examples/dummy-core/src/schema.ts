// SPDX-License-Identifier: MIT
import { customFieldsColumn } from 'counterbook';
import { index, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const cbDummy = pgSchema('cb_dummy');

export const contact = cbDummy.table(
  'contact',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    customFields: customFieldsColumn(),
    // Refs into the PII store for `pii` extension fields: { plugin: { key: ref } }.
    customFieldsPrivate: jsonb('custom_fields_private')
      .$type<Record<string, Record<string, string>>>()
      .notNull()
      .default({}),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('contact_organization_idx').on(t.organizationId)],
);
