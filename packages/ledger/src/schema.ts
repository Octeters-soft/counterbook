// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const xid8 = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'xid8';
  },
});

const currentXact = sql`pg_current_xact_id()`;

export const cbLedger = pgSchema('cb_ledger');

export const ledgerAccount = cbLedger.table(
  'ledger_account',
  {
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    accountPath: text('account_path').notNull(),
    balanceLimits: jsonb('balance_limits'),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.book, t.accountPath] })],
);

export const referenceRegistry = cbLedger.table(
  'reference_registry',
  {
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    reference: text('reference').notNull(),
    kind: text('kind', { enum: ['post', 'reverse', 'hold', 'commitHold', 'voidHold'] }).notNull(),
    targetId: uuid('target_id').notNull(),
    contentHash: text('content_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.book, t.reference] })],
);

export const ledgerTransaction = cbLedger.table(
  'ledger_transaction',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    reference: text('reference').notNull(),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    metadata: jsonb('metadata').notNull().default({}),
    reversalOfId: uuid('reversal_of_id'),
    holdId: uuid('hold_id'),
    chainPosition: bigint('chain_position', { mode: 'bigint' }),
    chainHash: text('chain_hash'),
    actor: jsonb('actor').notNull(),
    callId: uuid('call_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ledger_transaction_reference_idx').on(t.organizationId, t.book, t.reference),
    uniqueIndex('ledger_transaction_reversal_of_idx').on(t.reversalOfId),
    uniqueIndex('ledger_transaction_chain_idx').on(t.organizationId, t.book, t.chainPosition),
    index('ledger_transaction_org_date_idx').on(t.organizationId, t.book, t.effectiveDate),
    index('ledger_transaction_hold_idx').on(t.holdId),
  ],
);

export const posting = cbLedger.table(
  'posting',
  {
    sequenceNo: bigserial('sequence_no', { mode: 'bigint' }).primaryKey(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => ledgerTransaction.id),
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    account: text('account').notNull(),
    asset: text('asset').notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    dimensions: jsonb('dimensions').notNull().default({}),
    metadata: jsonb('metadata').notNull().default({}),
    dbTransactionId: xid8('db_transaction_id').notNull().default(currentXact),
  },
  (t) => [
    index('posting_account_idx').on(
      t.organizationId,
      t.book,
      t.account,
      t.asset,
      t.dbTransactionId,
      t.sequenceNo,
    ),
    index('posting_order_idx').on(t.organizationId, t.dbTransactionId, t.sequenceNo),
    index('posting_transaction_idx').on(t.transactionId),
    index('posting_dimensions_idx').using('gin', t.dimensions),
  ],
);

export const hold = cbLedger.table(
  'hold',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    reference: text('reference').notNull(),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    status: text('status', { enum: ['pending', 'committed', 'voided', 'expired'] })
      .notNull()
      .default('pending'),
    metadata: jsonb('metadata').notNull().default({}),
    actor: jsonb('actor').notNull(),
    callId: uuid('call_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('hold_org_status_idx').on(t.organizationId, t.status, t.expiresAt),
    uniqueIndex('hold_reference_idx').on(t.organizationId, t.book, t.reference),
  ],
);

export const holdLine = cbLedger.table(
  'hold_line',
  {
    sequenceNo: bigserial('sequence_no', { mode: 'bigint' }).primaryKey(),
    holdId: uuid('hold_id')
      .notNull()
      .references(() => hold.id),
    lineIndex: integer('line_index').notNull(),
    kind: text('kind', { enum: ['hold', 'release'] }).notNull(),
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    account: text('account').notNull(),
    asset: text('asset').notNull(),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    dimensions: jsonb('dimensions').notNull().default({}),
    metadata: jsonb('metadata').notNull().default({}),
    dbTransactionId: xid8('db_transaction_id').notNull().default(currentXact),
  },
  (t) => [
    index('hold_line_account_idx').on(
      t.organizationId,
      t.book,
      t.account,
      t.asset,
      t.dbTransactionId,
      t.sequenceNo,
    ),
    index('hold_line_order_idx').on(t.organizationId, t.dbTransactionId, t.sequenceNo),
    index('hold_line_hold_idx').on(t.holdId, t.lineIndex),
  ],
);

export const holdHistory = cbLedger.table(
  'hold_history',
  {
    id: uuid('id').primaryKey(),
    holdId: uuid('hold_id')
      .notNull()
      .references(() => hold.id),
    organizationId: text('organization_id').notNull(),
    kind: text('kind', { enum: ['commit', 'void', 'expire'] }).notNull(),
    transactionId: uuid('transaction_id'),
    actor: jsonb('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('hold_history_hold_idx').on(t.holdId)],
);

export const transactionMetadataHistory = cbLedger.table(
  'transaction_metadata_history',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => ledgerTransaction.id),
    metadata: jsonb('metadata').notNull(),
    actor: jsonb('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('transaction_metadata_history_transaction_idx').on(t.transactionId, t.createdAt)],
);

export const dailyBalance = cbLedger.table(
  'daily_balance',
  {
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    account: text('account').notNull(),
    asset: text('asset').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    postedAmount: numeric('posted_amount', { precision: 38, scale: 0 }).notNull().default('0'),
    pendingInAmount: numeric('pending_in_amount', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    pendingOutAmount: numeric('pending_out_amount', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
  },
  (t) => [
    primaryKey({
      name: 'daily_balance_pk',
      columns: [t.organizationId, t.book, t.account, t.asset, t.day],
    }),
  ],
);

export const dailyBalanceByDimension = cbLedger.table(
  'daily_balance_by_dimension',
  {
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    account: text('account').notNull(),
    asset: text('asset').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    dimensionKey: text('dimension_key').notNull(),
    dimensionValue: text('dimension_value').notNull(),
    postedAmount: numeric('posted_amount', { precision: 38, scale: 0 }).notNull().default('0'),
  },
  (t) => [
    primaryKey({
      name: 'daily_balance_by_dimension_pk',
      columns: [
        t.organizationId,
        t.book,
        t.dimensionKey,
        t.dimensionValue,
        t.account,
        t.asset,
        t.day,
      ],
    }),
  ],
);

export const dailyBalanceProgress = cbLedger.table('daily_balance_progress', {
  organizationId: text('organization_id').primaryKey(),
  postingDbTransactionId: xid8('posting_db_transaction_id')
    .notNull()
    .default(sql`'0'::xid8`),
  postingSequenceNo: bigint('posting_sequence_no', { mode: 'bigint' })
    .notNull()
    .default(sql`0`),
  pendingDbTransactionId: xid8('pending_db_transaction_id')
    .notNull()
    .default(sql`'0'::xid8`),
  pendingSequenceNo: bigint('pending_sequence_no', { mode: 'bigint' })
    .notNull()
    .default(sql`0`),
  // The [book, dimension] pairs whose dimension rollup is complete up to the posting cursor.
  dimensions: jsonb('dimensions').$type<[string, string][]>().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const monitor = cbLedger.table(
  'monitor',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    accountPrefix: text('account_prefix').notNull(),
    asset: text('asset').notNull(),
    balancePart: text('balance_part', { enum: ['posted', 'available'] }).notNull(),
    operator: text('operator', { enum: ['gte', 'lte'] }).notNull(),
    threshold: numeric('threshold', { precision: 38, scale: 0 }).notNull(),
    description: text('description'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('monitor_org_idx').on(t.organizationId, t.book, t.asset)],
);

export const monitorState = cbLedger.table(
  'monitor_state',
  {
    organizationId: text('organization_id').notNull(),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitor.id, { onDelete: 'cascade' }),
    account: text('account').notNull(),
    isMet: boolean('is_met').notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.account] })],
);

export const bookChainHead = cbLedger.table(
  'book_chain_head',
  {
    organizationId: text('organization_id').notNull(),
    book: text('book').notNull(),
    chainPosition: bigint('chain_position', { mode: 'bigint' }).notNull(),
    chainHash: text('chain_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.book] })],
);
