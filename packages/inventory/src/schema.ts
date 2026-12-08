// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { account } from '@counterbook/accounting/schema';
import { item, unitOfMeasure } from '@counterbook/item/schema';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  boolean,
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
  date,
} from 'drizzle-orm/pg-core';

export const ocInventory = pgSchema('oc_inventory');

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const location = ocInventory.table(
  'location',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    parentId: uuid('parent_id').references((): AnyPgColumn => location.id),
    isGroup: boolean('is_group').notNull().default(false),
    kind: text('kind'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    status: text('status', { enum: ['active', 'inactive'] })
      .notNull()
      .default('active'),
    address: text('address'),
    customFields: customFieldsColumn(),
    version: integer('version').notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('location_code_idx').on(t.organizationId, t.code),
    index('location_parent_idx').on(t.organizationId, t.parentId),
  ],
);

/** Stock account overrides: item, category or location → a GL account of subtype `stock`. */
export const stockAccountOverride = ocInventory.table(
  'stock_account_override',
  {
    organizationId: text('organization_id').notNull(),
    appliesTo: text('applies_to', { enum: ['item', 'category', 'location'] }).notNull(),
    appliesToId: uuid('applies_to_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    ...timestamps,
  },
  (t) => [
    primaryKey({
      name: 'stock_account_override_pk',
      columns: [t.organizationId, t.appliesTo, t.appliesToId],
    }),
  ],
);

/** Adjustment and wastage reasons (data). `account` is an accounting account reference. */
export const adjustmentReason = ocInventory.table(
  'adjustment_reason',
  {
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    direction: text('direction', { enum: ['in', 'out', 'both'] }).notNull(),
    account: jsonb('account').$type<Record<string, string>>(),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [primaryKey({ name: 'adjustment_reason_pk', columns: [t.organizationId, t.code] })],
);

/** The valuation method in use for an item, recorded on its first movement (insert-only). */
export const itemValuationMethod = ocInventory.table(
  'item_valuation_method',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    method: text('method', { enum: ['movingAverage', 'fifo'] }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('item_valuation_method_item_idx').on(t.organizationId, t.itemId, t.recordedAt)],
);

export const MOVEMENT_KINDS = [
  'receipt',
  'issue',
  'return',
  'supplierReturn',
  'adjustment',
  'wastage',
  'opening',
  'revaluation',
  'transferOut',
  'transferIn',
] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export const MOVEMENT_STATUSES = ['draft', 'submitted', 'posted', 'reversed', 'cancelled'] as const;
export type MovementStatus = (typeof MOVEMENT_STATUSES)[number];

export const movement = ocInventory.table(
  'movement',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    kind: text('kind', { enum: MOVEMENT_KINDS }).notNull(),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    number: text('number'),
    status: text('status', { enum: MOVEMENT_STATUSES }).notNull().default('draft'),
    holdReason: text('hold_reason'),
    locationId: uuid('location_id')
      .notNull()
      .references(() => location.id),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    purpose: text('purpose'),
    reasonCode: text('reason_code'),
    // GL counter account for receipts and supplier returns (an accounting account reference).
    offsetAccount: jsonb('offset_account').$type<Record<string, string>>(),
    returnedMovementId: uuid('returned_movement_id').references((): AnyPgColumn => movement.id),
    reversalOfId: uuid('reversal_of_id').references((): AnyPgColumn => movement.id),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    description: text('description'),
    postedEntryId: text('posted_entry_id'),
    // Posted with the `inventory.backdate` override.
    isBackdated: boolean('is_backdated').notNull().default(false),
    createdBy: jsonb('created_by').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    customFields: customFieldsColumn(),
    version: integer('version').notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('movement_number_idx')
      .on(t.organizationId, t.kind, t.number)
      .where(sql`number IS NOT NULL`),
    uniqueIndex('movement_reversal_of_idx')
      .on(t.reversalOfId)
      .where(sql`reversal_of_id IS NOT NULL`),
    index('movement_location_idx').on(t.organizationId, t.locationId, t.postingDate),
    index('movement_source_idx').on(t.organizationId, t.sourceType, t.sourceId),
  ],
);

export const movementLine = ocInventory.table(
  'movement_line',
  {
    movementId: uuid('movement_id')
      .notNull()
      .references(() => movement.id, { onDelete: 'cascade' }),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    quantityInStockUnit: numeric('quantity_in_stock_unit', { precision: 20, scale: 6 }).notNull(),
    unitCost: numeric('unit_cost', { precision: 38, scale: 12 }),
    // Given by the caller for inflows instead of a unit cost; otherwise computed at posting.
    manualValue: bigint('manual_value', { mode: 'bigint' }),
    // The value posted (a document fact set at posting). Signed like the movement's direction.
    value: bigint('value', { mode: 'bigint' }),
    // The reservation an issue or transfer line fulfils.
    reservationId: uuid('reservation_id'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    customFields: customFieldsColumn(),
  },
  (t) => [
    primaryKey({ name: 'movement_line_pk', columns: [t.movementId, t.lineNo] }),
    index('movement_line_item_idx').on(t.organizationId, t.itemId),
  ],
);

/** A FIFO layer. Insert-only: remaining quantity and value are ledger balances. */
export const fifoCostLayer = ocInventory.table(
  'fifo_cost_layer',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => location.id),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    sequenceNo: bigint('sequence_no', { mode: 'bigint' }).notNull().generatedAlwaysAsIdentity(),
    movementId: uuid('movement_id')
      .notNull()
      .references(() => movement.id),
    lineNo: integer('line_no').notNull(),
    unitCost: numeric('unit_cost', { precision: 38, scale: 12 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('fifo_cost_layer_order_idx').on(
      t.organizationId,
      t.locationId,
      t.itemId,
      t.effectiveDate,
      t.sequenceNo,
    ),
    uniqueIndex('fifo_cost_layer_source_idx').on(t.movementId, t.lineNo),
  ],
);

/**
 * A backdating correction of one outflow line's value: the line's effective value
 * is its posted value plus these. Insert-only.
 */
export const backdatedCostAdjustment = ocInventory.table(
  'backdated_cost_adjustment',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    revaluationId: uuid('revaluation_id')
      .notNull()
      .references(() => movement.id),
    movementId: uuid('movement_id')
      .notNull()
      .references(() => movement.id),
    lineNo: integer('line_no').notNull(),
    // More cost out is positive.
    valueChange: bigint('value_change', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('backdated_cost_adjustment_line_idx').on(t.movementId, t.lineNo)],
);

export const TRANSFER_STATUSES = [
  'draft',
  'dispatched',
  'partiallyReceived',
  'received',
  'closed',
  'cancelled',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const transfer = ocInventory.table(
  'transfer',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    number: text('number'),
    fromLocationId: uuid('from_location_id')
      .notNull()
      .references(() => location.id),
    toLocationId: uuid('to_location_id')
      .notNull()
      .references(() => location.id),
    status: text('status', { enum: TRANSFER_STATUSES }).notNull().default('draft'),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    description: text('description'),
    dispatchMovementId: uuid('dispatch_movement_id').references(() => movement.id),
    closeReasonCode: text('close_reason_code'),
    closePostedEntryId: text('close_posted_entry_id'),
    createdBy: jsonb('created_by').notNull(),
    customFields: customFieldsColumn(),
    version: integer('version').notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('transfer_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
  ],
);

export const transferLine = ocInventory.table(
  'transfer_line',
  {
    transferId: uuid('transfer_id')
      .notNull()
      .references(() => transfer.id, { onDelete: 'cascade' }),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    quantityInStockUnit: numeric('quantity_in_stock_unit', { precision: 20, scale: 6 }).notNull(),
    reservationId: uuid('reservation_id'),
    // Set at dispatch.
    dispatchedValue: bigint('dispatched_value', { mode: 'bigint' }),
    fromAccount: jsonb('from_account').$type<Record<string, string>>(),
    usesTransit: boolean('uses_transit'),
    // Running totals of receipts.
    receivedQuantity: numeric('received_quantity', { precision: 20, scale: 6 })
      .notNull()
      .default('0'),
    receivedValue: bigint('received_value', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    writtenOffValue: bigint('written_off_value', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [primaryKey({ name: 'transfer_line_pk', columns: [t.transferId, t.lineNo] })],
);

export const RESERVATION_STATUSES = ['active', 'fulfilled', 'released'] as const;

export const reservation = ocInventory.table(
  'reservation',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => location.id),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    remaining: numeric('remaining', { precision: 20, scale: 6 }).notNull(),
    status: text('status', { enum: RESERVATION_STATUSES }).notNull().default('active'),
    holdId: uuid('hold_id'),
    generation: integer('generation').notNull().default(1),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    createdBy: jsonb('created_by').notNull(),
    ...timestamps,
  },
  (t) => [
    index('reservation_item_idx').on(t.organizationId, t.locationId, t.itemId),
    index('reservation_source_idx').on(t.organizationId, t.sourceType, t.sourceId),
  ],
);

export const COUNT_STATUSES = ['draft', 'submitted', 'posted', 'cancelled'] as const;

export const stockCount = ocInventory.table(
  'stock_count',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    number: text('number'),
    locationId: uuid('location_id')
      .notNull()
      .references(() => location.id),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    reasonCode: text('reason_code').notNull(),
    status: text('status', { enum: COUNT_STATUSES }).notNull().default('draft'),
    holdReason: text('hold_reason'),
    gainMovementId: uuid('gain_movement_id').references(() => movement.id),
    lossMovementId: uuid('loss_movement_id').references(() => movement.id),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    description: text('description'),
    createdBy: jsonb('created_by').notNull(),
    version: integer('version').notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('stock_count_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
  ],
);

export const stockCountLine = ocInventory.table(
  'stock_count_line',
  {
    stockCountId: uuid('stock_count_id')
      .notNull()
      .references(() => stockCount.id, { onDelete: 'cascade' }),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id),
    organizationId: text('organization_id').notNull(),
    // On hand when the count started, for reference.
    systemQuantity: numeric('system_quantity', { precision: 20, scale: 6 }).notNull(),
    countedQuantity: numeric('counted_quantity', { precision: 20, scale: 6 }),
    unitCost: numeric('unit_cost', { precision: 38, scale: 12 }),
    // counted − on hand at posting.
    quantityDifference: numeric('quantity_difference', { precision: 20, scale: 6 }),
  },
  (t) => [primaryKey({ name: 'stock_count_line_pk', columns: [t.stockCountId, t.itemId] })],
);

/** An opening-stock import, idempotent on its batch ref and content. */
export const openingStockImport = ocInventory.table(
  'opening_stock_import',
  {
    organizationId: text('organization_id').notNull(),
    importReference: text('import_reference').notNull(),
    contentHash: text('content_hash').notNull(),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    movementIds: jsonb('movement_ids').$type<string[]>().notNull(),
    postedEntryId: text('posted_entry_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'opening_stock_import_pk', columns: [t.organizationId, t.importReference] }),
  ],
);
