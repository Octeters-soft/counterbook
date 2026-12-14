// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { account } from '@counterbook/accounting/schema';
import { sql } from 'drizzle-orm';
import {
  bigint,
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

export const cbProcurement = pgSchema('cb_procurement');

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const ISSUED_VARIANCES = ['priceVariance', 'consumption'] as const;
export type IssuedVariance = (typeof ISSUED_VARIANCES)[number];

export const BILL_BEFORE = ['never', 'nonStock'] as const;
export type BillBeforeReceipt = (typeof BILL_BEFORE)[number];

export const settings = cbProcurement.table('settings', {
  organizationId: text('organization_id').primaryKey(),
  receiptTolerancePct: integer('receipt_tolerance_pct').notNull().default(0),
  priceTolerancePct: integer('price_tolerance_pct').notNull().default(0),
  priceToleranceAmount: bigint('price_tolerance_amount', { mode: 'bigint' }).notNull().default(0n),
  issuedVariance: text('issued_variance', { enum: ISSUED_VARIANCES })
    .notNull()
    .default('priceVariance'),
  billBeforeReceipt: text('bill_before_receipt', { enum: BILL_BEFORE }).notNull().default('never'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const REQUISITION_STATUSES = [
  'draft',
  'submitted',
  'approved',
  'closed',
  'cancelled',
] as const;
export type RequisitionStatus = (typeof REQUISITION_STATUSES)[number];

export const purchaseRequisition = cbProcurement.table(
  'purchase_requisition',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    number: text('number'),
    status: text('status', { enum: REQUISITION_STATUSES }).notNull().default('draft'),
    documentDate: date('document_date', { mode: 'string' }).notNull(),
    neededBy: date('needed_by', { mode: 'string' }),
    holdReason: text('hold_reason'),
    rowVersion: integer('row_version').notNull().default(1),
    contentHash: text('content_hash').notNull(),
    createdBy: jsonb('created_by').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('purchase_requisition_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
    index('purchase_requisition_status_idx').on(t.organizationId, t.status),
  ],
);

export const purchaseRequisitionLine = cbProcurement.table(
  'purchase_requisition_line',
  {
    id: uuid('id').primaryKey(),
    purchaseRequisitionId: uuid('purchase_requisition_id')
      .notNull()
      .references(() => purchaseRequisition.id),
    organizationId: text('organization_id').notNull(),
    lineNo: integer('line_no').notNull(),
    itemId: uuid('item_id'),
    description: text('description'),
    accountId: uuid('account_id').references(() => account.id),
    quantity: text('quantity').notNull(),
    unitId: uuid('unit_id'),
    estimatedPrice: bigint('estimated_price', { mode: 'bigint' }).notNull(),
    locationId: uuid('location_id'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    taxCategory: text('tax_category'),
    customFields: customFieldsColumn(),
  },
  (t) => [
    index('purchase_requisition_line_dimensions_idx').using('gin', t.dimensions),
    index('purchase_requisition_line_requisition_idx').on(t.purchaseRequisitionId),
  ],
);

export const RFQ_STATUSES = ['draft', 'sent', 'closed', 'cancelled'] as const;
export type RfqStatus = (typeof RFQ_STATUSES)[number];

export const requestForQuotation = cbProcurement.table(
  'request_for_quotation',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    number: text('number'),
    status: text('status', { enum: RFQ_STATUSES }).notNull().default('draft'),
    documentDate: date('document_date', { mode: 'string' }).notNull(),
    rowVersion: integer('row_version').notNull().default(1),
    cancelReason: text('cancel_reason'),
    contentHash: text('content_hash').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('request_for_quotation_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
  ],
);

export const requestForQuotationLine = cbProcurement.table(
  'request_for_quotation_line',
  {
    id: uuid('id').primaryKey(),
    requestForQuotationId: uuid('request_for_quotation_id')
      .notNull()
      .references(() => requestForQuotation.id),
    organizationId: text('organization_id').notNull(),
    lineNo: integer('line_no').notNull(),
    purchaseRequisitionLineId: uuid('purchase_requisition_line_id'),
    itemId: uuid('item_id'),
    description: text('description'),
    accountId: uuid('account_id').references(() => account.id),
    quantity: text('quantity').notNull(),
    unitId: uuid('unit_id'),
    locationId: uuid('location_id'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [
    index('request_for_quotation_line_dimensions_idx').using('gin', t.dimensions),
    index('request_for_quotation_line_request_idx').on(t.requestForQuotationId),
  ],
);

export const requestForQuotationSupplier = cbProcurement.table(
  'request_for_quotation_supplier',
  {
    requestForQuotationId: uuid('request_for_quotation_id')
      .notNull()
      .references(() => requestForQuotation.id),
    partyId: uuid('party_id').notNull(),
    organizationId: text('organization_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.requestForQuotationId, t.partyId] })],
);

export const QUOTATION_STATUSES = ['draft', 'submitted', 'expired'] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];

export const supplierQuotation = cbProcurement.table(
  'supplier_quotation',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    requestForQuotationId: uuid('request_for_quotation_id')
      .notNull()
      .references(() => requestForQuotation.id),
    partyId: uuid('party_id').notNull(),
    number: text('number'),
    status: text('status', { enum: QUOTATION_STATUSES }).notNull().default('draft'),
    validUntil: date('valid_until', { mode: 'string' }).notNull(),
    leadTimeDays: integer('lead_time_days'),
    rowVersion: integer('row_version').notNull().default(1),
    contentHash: text('content_hash').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [index('supplier_quotation_request_idx').on(t.requestForQuotationId)],
);

export const supplierQuotationLine = cbProcurement.table(
  'supplier_quotation_line',
  {
    id: uuid('id').primaryKey(),
    supplierQuotationId: uuid('supplier_quotation_id')
      .notNull()
      .references(() => supplierQuotation.id),
    organizationId: text('organization_id').notNull(),
    requestForQuotationLineId: uuid('request_for_quotation_line_id')
      .notNull()
      .references(() => requestForQuotationLine.id),
    quantity: text('quantity').notNull(),
    unitPrice: bigint('unit_price', { mode: 'bigint' }).notNull(),
    taxCategory: text('tax_category'),
    leadTimeDays: integer('lead_time_days'),
  },
  (t) => [index('supplier_quotation_line_quotation_idx').on(t.supplierQuotationId)],
);

export const COMPARISON_STATUSES = ['draft', 'submitted', 'approved', 'cancelled'] as const;
export type ComparisonStatus = (typeof COMPARISON_STATUSES)[number];

export const quotationComparison = cbProcurement.table(
  'quotation_comparison',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    requestForQuotationId: uuid('request_for_quotation_id')
      .notNull()
      .references(() => requestForQuotation.id),
    number: text('number'),
    status: text('status', { enum: COMPARISON_STATUSES }).notNull().default('draft'),
    holdReason: text('hold_reason'),
    contentHash: text('content_hash').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [index('quotation_comparison_request_idx').on(t.requestForQuotationId)],
);

export const quotationComparisonLine = cbProcurement.table(
  'quotation_comparison_line',
  {
    id: uuid('id').primaryKey(),
    quotationComparisonId: uuid('quotation_comparison_id')
      .notNull()
      .references(() => quotationComparison.id),
    organizationId: text('organization_id').notNull(),
    requestForQuotationLineId: uuid('request_for_quotation_line_id')
      .notNull()
      .references(() => requestForQuotationLine.id),
    supplierQuotationLineId: uuid('supplier_quotation_line_id')
      .notNull()
      .references(() => supplierQuotationLine.id),
    quantity: text('quantity').notNull(),
    justification: text('justification'),
  },
  (t) => [index('quotation_comparison_line_comparison_idx').on(t.quotationComparisonId)],
);

export const ORDER_STATUSES = ['draft', 'submitted', 'open', 'closed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const purchaseOrder = cbProcurement.table(
  'purchase_order',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    number: text('number'),
    partyId: uuid('party_id').notNull(),
    status: text('status', { enum: ORDER_STATUSES }).notNull().default('draft'),
    revision: integer('revision').notNull().default(1),
    documentDate: date('document_date', { mode: 'string' }).notNull(),
    holdReason: text('hold_reason'),
    quotationComparisonId: uuid('quotation_comparison_id'),
    rowVersion: integer('row_version').notNull().default(1),
    contentHash: text('content_hash').notNull(),
    createdBy: jsonb('created_by').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('purchase_order_number_idx')
      .on(t.organizationId, t.number)
      .where(sql`number IS NOT NULL`),
    index('purchase_order_party_idx').on(t.organizationId, t.partyId, t.status),
  ],
);

export const purchaseOrderLine = cbProcurement.table(
  'purchase_order_line',
  {
    id: uuid('id').primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => purchaseOrder.id),
    organizationId: text('organization_id').notNull(),
    lineNo: integer('line_no').notNull(),
    purchaseRequisitionLineId: uuid('purchase_requisition_line_id'),
    itemId: uuid('item_id'),
    description: text('description'),
    accountId: uuid('account_id').references(() => account.id),
    quantity: text('quantity').notNull(),
    unitId: uuid('unit_id'),
    unitPrice: bigint('unit_price', { mode: 'bigint' }).notNull(),
    locationId: uuid('location_id'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    taxCategory: text('tax_category'),
    customFields: customFieldsColumn(),
  },
  (t) => [
    index('purchase_order_line_dimensions_idx').using('gin', t.dimensions),
    index('purchase_order_line_order_idx').on(t.orderId),
  ],
);

export const RECEIPT_STATUSES = ['draft', 'posted', 'reversed'] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export const goodsReceipt = cbProcurement.table(
  'goods_receipt',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    orderId: uuid('order_id'),
    partyId: uuid('party_id').notNull(),
    locationId: uuid('location_id'),
    number: text('number'),
    status: text('status', { enum: RECEIPT_STATUSES }).notNull().default('draft'),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    movementId: uuid('movement_id'),
    postedEntryId: uuid('posted_entry_id'),
    rowVersion: integer('row_version').notNull().default(1),
    contentHash: text('content_hash').notNull(),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [index('goods_receipt_order_idx').on(t.orderId)],
);

export const goodsReceiptLine = cbProcurement.table(
  'goods_receipt_line',
  {
    id: uuid('id').primaryKey(),
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => goodsReceipt.id),
    organizationId: text('organization_id').notNull(),
    lineNo: integer('line_no').notNull(),
    orderLineId: uuid('order_line_id'),
    itemId: uuid('item_id'),
    description: text('description'),
    accountId: uuid('account_id').references(() => account.id),
    quantityAccepted: text('quantity_accepted').notNull(),
    quantityRejected: text('quantity_rejected').notNull().default('0'),
    unitId: uuid('unit_id'),
    unitPrice: bigint('unit_price', { mode: 'bigint' }).notNull(),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    taxCategory: text('tax_category'),
  },
  (t) => [
    index('goods_receipt_line_dimensions_idx').using('gin', t.dimensions),
    index('goods_receipt_line_receipt_idx').on(t.receiptId),
  ],
);

export const billMatch = cbProcurement.table(
  'bill_match',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    billId: uuid('bill_id').notNull(),
    partyId: uuid('party_id').notNull(),
    documentDate: date('document_date', { mode: 'string' }).notNull(),
    contentHash: text('content_hash').notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex('bill_match_bill_idx').on(t.organizationId, t.billId)],
);

export const billMatchLine = cbProcurement.table(
  'bill_match_line',
  {
    id: uuid('id').primaryKey(),
    billMatchId: uuid('bill_match_id')
      .notNull()
      .references(() => billMatch.id),
    organizationId: text('organization_id').notNull(),
    lineNo: integer('line_no').notNull(),
    receiptLineId: uuid('receipt_line_id'),
    orderLineId: uuid('order_line_id'),
    quantity: text('quantity').notNull(),
    unitPrice: bigint('unit_price', { mode: 'bigint' }).notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    orderUnitPrice: bigint('order_unit_price', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    index('bill_match_line_match_idx').on(t.billMatchId),
    index('bill_match_line_receipt_idx').on(t.receiptLineId),
  ],
);

export const RETURN_STATUSES = ['draft', 'posted'] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];

export const supplierReturn = cbProcurement.table(
  'supplier_return',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => goodsReceipt.id),
    number: text('number'),
    status: text('status', { enum: RETURN_STATUSES }).notNull().default('draft'),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    movementId: uuid('movement_id'),
    debitNoteId: uuid('debit_note_id'),
    contentHash: text('content_hash').notNull(),
    ...timestamps,
  },
  (t) => [index('supplier_return_receipt_idx').on(t.receiptId)],
);

export const supplierReturnLine = cbProcurement.table(
  'supplier_return_line',
  {
    id: uuid('id').primaryKey(),
    returnId: uuid('return_id')
      .notNull()
      .references(() => supplierReturn.id),
    organizationId: text('organization_id').notNull(),
    receiptLineId: uuid('receipt_line_id')
      .notNull()
      .references(() => goodsReceiptLine.id),
    quantity: text('quantity').notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
  },
  (t) => [index('supplier_return_line_return_idx').on(t.returnId)],
);

/** One row per bill whose variance and budget consume have been applied. */
export const processedBill = cbProcurement.table(
  'processed_bill',
  {
    organizationId: text('organization_id').notNull(),
    billId: uuid('bill_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.billId] })],
);
