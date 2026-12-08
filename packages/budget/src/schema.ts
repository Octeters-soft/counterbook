// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { account } from '@counterbook/accounting/schema';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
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

export const ocBudget = pgSchema('oc_budget');

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const BUDGET_STATUSES = ['draft', 'submitted', 'approved', 'closed'] as const;
export type BudgetStatus = (typeof BUDGET_STATUSES)[number];

export const STAGES = ['requisition', 'order', 'actual'] as const;
export type Stage = (typeof STAGES)[number];

export const POLICIES = ['stop', 'warn', 'ignore'] as const;
export type PolicyAction = (typeof POLICIES)[number];

export interface Policy {
  requisition: PolicyAction;
  order: PolicyAction;
  actual: PolicyAction;
}

export const budget = ocBudget.table(
  'budget',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    fromDate: date('from_date', { mode: 'string' }).notNull(),
    toDate: date('to_date', { mode: 'string' }).notNull(),
    dimensionKeys: jsonb('dimension_keys').$type<string[]>().notNull().default([]),
    status: text('status', { enum: BUDGET_STATUSES }).notNull().default('draft'),
    holdReason: text('hold_reason'),
    /** Approved version. Zero until the first approval. */
    approvedVersion: integer('approved_version').notNull().default(0),
    /** Optimistic lock, independent of `version`. */
    rowVersion: integer('row_version').notNull().default(1),
    policy: jsonb('policy').$type<Policy>().notNull(),
    thresholds: jsonb('thresholds').$type<number[]>().notNull().default([]),
    number: text('number'),
    /** Lines of a revision that is waiting for approval. */
    pendingRevisionLines: jsonb('pending_revision_lines').$type<PendingLine[] | null>(),
    /** The held revision asked to pass a line cut with `budget.override`. */
    pendingOverride: boolean('pending_override').notNull().default(false),
    contentHash: text('content_hash').notNull(),
    createdBy: jsonb('created_by').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('budget_code_idx').on(t.organizationId, t.code),
    uniqueIndex('budget_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
    index('budget_status_idx').on(t.organizationId, t.status),
  ],
);

export interface PendingLine {
  id: string;
  accountId: string;
  dimensions: Record<string, string>;
  amount: string;
  phasing: Record<string, string> | null;
}

export const budgetLine = ocBudget.table(
  'budget_line',
  {
    id: uuid('id').primaryKey(),
    budgetId: uuid('budget_id')
      .notNull()
      .references(() => budget.id),
    organizationId: text('organization_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    periodSplit: jsonb('period_split').$type<Record<string, string> | null>(),
    isRemoved: boolean('is_removed').notNull().default(false),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    index('budget_line_budget_idx').on(t.budgetId),
    index('budget_line_account_idx').on(t.organizationId, t.accountId),
  ],
);

/** Insert-only snapshot of each approved version. */
export const budgetVersion = ocBudget.table(
  'budget_version',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    budgetId: uuid('budget_id')
      .notNull()
      .references(() => budget.id),
    version: integer('version').notNull(),
    lines: jsonb('lines').$type<PendingLine[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('budget_version_idx').on(t.budgetId, t.version)],
);

export const COMMITMENT_STATUSES = ['active', 'closed'] as const;

/** One ledger hold per order line and matching budget line. */
export const budgetCommitment = ocBudget.table(
  'budget_commitment',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    budgetId: uuid('budget_id')
      .notNull()
      .references(() => budget.id),
    budgetLineId: uuid('budget_line_id')
      .notNull()
      .references(() => budgetLine.id),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    revision: integer('revision').notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    holdId: uuid('hold_id').notNull(),
    reference: text('reference').notNull(),
    status: text('status', { enum: COMMITMENT_STATUSES }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('budget_commitment_source_idx').on(
      t.organizationId,
      t.sourceId,
      t.revision,
      t.budgetLineId,
    ),
    uniqueIndex('budget_commitment_reference_idx').on(t.organizationId, t.reference),
    index('budget_commitment_line_idx').on(t.budgetLineId, t.status),
  ],
);

/**
 * A reference budget is about to post to the budget book. The posting guard allows a write
 * only when this row exists, so nothing else can post into the book.
 */
export const budgetPostingPermit = ocBudget.table(
  'budget_posting_permit',
  {
    organizationId: text('organization_id').notNull(),
    reference: text('reference').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'budget_posting_permit_pk', columns: [t.organizationId, t.reference] }),
  ],
);

/** Ledger monitor ids for a line's thresholds. */
export const budgetLineMonitor = ocBudget.table(
  'budget_line_monitor',
  {
    organizationId: text('organization_id').notNull(),
    budgetLineId: uuid('budget_line_id')
      .notNull()
      .references(() => budgetLine.id),
    percent: integer('percent').notNull(),
    monitorId: uuid('monitor_id').notNull(),
  },
  (t) => [
    primaryKey({ name: 'budget_line_monitor_pk', columns: [t.budgetLineId, t.percent] }),
    uniqueIndex('budget_line_monitor_id_idx').on(t.monitorId),
  ],
);
