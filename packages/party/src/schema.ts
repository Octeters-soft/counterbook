// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const ocParty = pgSchema('oc_party');

export const partyKind = ocParty.enum('party_kind', ['person', 'organization']);
export const partyStatus = ocParty.enum('party_status', ['active', 'inactive', 'blocked']);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const party = ocParty.table(
  'party',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    kind: partyKind('kind').notNull(),
    code: text('code'),
    displayName: text('display_name').notNull(),
    legalNameEncryptedId: uuid('legal_name_encrypted_id'),
    legalName: text('legal_name'),
    status: partyStatus('status').notNull().default('active'),
    notes: text('notes'),
    customFields: customFieldsColumn(),
    // Refs into the PII store for extension fields marked `pii`: { plugin: { key: ref } }.
    customFieldsPrivate: jsonb('custom_fields_private')
      .$type<Record<string, Record<string, string>>>()
      .notNull()
      .default({}),
    version: integer('version').notNull().default(1),
    // Set when the party's personal data was erased; the row stays as a tombstone.
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('party_code_idx')
      .on(t.organizationId, t.code)
      .where(sql`code IS NOT NULL`),
    index('party_name_idx').on(t.organizationId, t.displayName),
  ],
);

export const partyRole = ocParty.table(
  'party_role',
  {
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    organizationId: text('organization_id').notNull(),
    terms: jsonb('terms').notNull().default({}),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    primaryKey({ name: 'party_role_pk', columns: [t.partyId, t.role] }),
    index('party_role_org_idx').on(t.organizationId, t.role),
  ],
);

export const contact = ocParty.table('contact', {
  id: uuid('id').primaryKey(),
  partyId: uuid('party_id')
    .notNull()
    .references(() => party.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  nameEncryptedId: uuid('name_encrypted_id').notNull(),
  emailEncryptedId: uuid('email_encrypted_id'),
  phoneEncryptedId: uuid('phone_encrypted_id'),
  title: text('title'),
  purposes: text('purposes')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  isPrimary: boolean('is_primary').notNull().default(false),
  ...timestamps,
});

export const address = ocParty.table('address', {
  id: uuid('id').primaryKey(),
  partyId: uuid('party_id')
    .notNull()
    .references(() => party.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  purpose: text('purpose', { enum: ['billing', 'shipping', 'registered', 'other'] }).notNull(),
  lines: jsonb('lines').$type<string[]>(),
  linesEncryptedId: uuid('lines_encrypted_id'),
  city: text('city'),
  region: text('region'),
  postalCode: text('postal_code'),
  country: text('country').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  ...timestamps,
});

export const taxIdentifier = ocParty.table(
  'tax_identifier',
  {
    id: uuid('id').primaryKey(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').notNull(),
    type: text('type').notNull(),
    country: text('country'),
    value: text('value'),
    valueEncryptedId: uuid('value_encrypted_id'),
    normalizedValue: text('normalized_value'),
    isUnique: boolean('is_unique').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('tax_identifier_unique_idx')
      .on(t.organizationId, t.type, t.normalizedValue)
      .where(sql`is_unique AND normalized_value IS NOT NULL`),
    index('tax_identifier_party_idx').on(t.partyId),
  ],
);

export const payoutMethod = ocParty.table('payout_method', {
  id: uuid('id').primaryKey(),
  partyId: uuid('party_id')
    .notNull()
    .references(() => party.id, { onDelete: 'cascade' }),
  organizationId: text('organization_id').notNull(),
  type: text('type').notNull(),
  detailsEncryptedId: uuid('details_encrypted_id').notNull(),
  label: text('label').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  active: boolean('active').notNull().default(true),
  ...timestamps,
});
