// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { sql } from 'drizzle-orm';
import {
  date,
  foreignKey,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const cbItem = pgSchema('cb_item');

export const VALUATION_METHODS = ['movingAverage', 'fifo'] as const;
export const ITEM_STATUSES = ['active', 'inactive'] as const;

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const settings = cbItem.table('settings', {
  organizationId: text('organization_id').primaryKey(),
  defaultValuationMethod: text('default_valuation_method', { enum: VALUATION_METHODS })
    .notNull()
    .default('movingAverage'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const unitOfMeasure = cbItem.table(
  'unit_of_measure',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    active: text('active', { enum: ['active', 'inactive'] })
      .notNull()
      .default('active'),
    ...timestamps,
  },
  (t) => [uniqueIndex('unit_of_measure_code_idx').on(t.organizationId, t.code)],
);

export const unitConversion = cbItem.table(
  'unit_conversion',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    fromUnitId: uuid('from_unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    toUnitId: uuid('to_unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    factor: text('factor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('unit_conversion_pair_idx').on(t.organizationId, t.fromUnitId, t.toUnitId)],
);

export const category = cbItem.table(
  'category',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    parentId: uuid('parent_id'),
    code: text('code'),
    name: text('name').notNull(),
    valuationMethod: text('valuation_method', { enum: VALUATION_METHODS }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('category_code_idx')
      .on(t.organizationId, t.code)
      .where(sql`code IS NOT NULL`),
    index('category_parent_idx').on(t.parentId),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [t.id],
    }),
  ],
);

export const item = cbItem.table(
  'item',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    categoryId: uuid('category_id').references(() => category.id),
    type: text('type').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    status: text('status', { enum: ITEM_STATUSES }).notNull().default('active'),
    valuationMethod: text('valuation_method', { enum: VALUATION_METHODS }),
    purchaseUnitId: uuid('purchase_unit_id').references(() => unitOfMeasure.id),
    stockUnitId: uuid('stock_unit_id').references(() => unitOfMeasure.id),
    issueUnitId: uuid('issue_unit_id').references(() => unitOfMeasure.id),
    customFields: customFieldsColumn(),
    version: integer('version').notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('item_code_idx').on(t.organizationId, t.code),
    index('item_category_idx').on(t.categoryId),
    index('item_type_idx').on(t.organizationId, t.type),
  ],
);

export const itemUnitConversion = cbItem.table(
  'item_unit_conversion',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id, { onDelete: 'cascade' }),
    fromUnitId: uuid('from_unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    toUnitId: uuid('to_unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    factor: text('factor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('item_unit_conversion_pair_idx').on(t.itemId, t.fromUnitId, t.toUnitId)],
);

export const itemPrice = cbItem.table(
  'item_price',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => item.id, { onDelete: 'cascade' }),
    supplierPartyId: text('supplier_party_id'),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => unitOfMeasure.id),
    currency: text('currency').notNull(),
    amount: text('amount').notNull(),
    effectiveDate: date('effective_date').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('item_price_lookup_idx').on(t.itemId, t.supplierPartyId, t.effectiveDate)],
);
