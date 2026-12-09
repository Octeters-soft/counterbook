// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const xid8 = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'xid8';
  },
});

export const cbCore = pgSchema('cb_core');

export const processedRequest = cbCore.table(
  'processed_request',
  {
    organizationId: text('organization_id').notNull(),
    key: text('key').notNull(),
    service: text('service').notNull(),
    actor: jsonb('actor').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response'),
    isCompleted: boolean('is_completed').notNull().default(false),
    /** `subjectType:subjectId` of every PII subject the call wrote or read. */
    personalDataSubjects: text('personal_data_subjects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Set when the response was dropped because one of its PII subjects was erased. */
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.key] }),
    index('processed_request_expires_at_idx').on(t.expiresAt),
    index('processed_request_personal_data_subjects_idx').using('gin', t.personalDataSubjects),
  ],
);

export const eventLog = cbCore.table(
  'event_log',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    payload: jsonb('payload').notNull(),
    actor: jsonb('actor').notNull(),
    callId: uuid('call_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    dbTransactionId: xid8('db_transaction_id')
      .notNull()
      .default(sql`pg_current_xact_id()`),
    sequenceNo: bigserial('sequence_no', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    index('event_log_org_order_idx').on(t.organizationId, t.dbTransactionId, t.sequenceNo),
    index('event_log_occurred_at_idx').on(t.occurredAt),
  ],
);

export const eventDelivery = cbCore.table(
  'event_delivery',
  {
    listenerId: text('listener_id').notNull(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => eventLog.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').notNull(),
    dbTransactionId: xid8('db_transaction_id').notNull(),
    sequenceNo: bigint('sequence_no', { mode: 'bigint' }).notNull(),
    status: text('status', { enum: ['pending', 'done', 'dead'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.listenerId, t.eventId] }),
    index('event_delivery_pending_idx')
      .on(t.listenerId, t.organizationId, t.dbTransactionId, t.sequenceNo)
      .where(sql`status = 'pending'`),
  ],
);

export const documentNumberCounter = cbCore.table(
  'document_number_counter',
  {
    organizationId: text('organization_id').notNull(),
    seriesId: text('series_id').notNull(),
    periodKey: text('period_key').notNull(),
    lastNumber: bigint('last_number', { mode: 'bigint' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.seriesId, t.periodKey] })],
);

export const personalData = cbCore.table(
  'personal_data',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    fieldName: text('field_name').notNull(),
    encryptedValue: text('encrypted_value'),
    encryptionKeyId: text('encryption_key_id').notNull(),
    lookupHash: text('lookup_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
  },
  (t) => [
    index('personal_data_subject_idx').on(t.organizationId, t.subjectType, t.subjectId),
    index('personal_data_search_idx')
      .on(t.organizationId, t.fieldName, t.lookupHash)
      .where(sql`lookup_hash IS NOT NULL`),
  ],
);

/** One row per erasure request that redacted something (insert-only). */
export const personalDataErasure = cbCore.table(
  'personal_data_erasure',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    reason: text('reason'),
    actor: jsonb('actor').notNull(),
    erasedFields: integer('erased_fields').notNull(),
    callId: text('call_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('personal_data_erasure_subject_idx').on(t.organizationId, t.subjectType, t.subjectId),
  ],
);
