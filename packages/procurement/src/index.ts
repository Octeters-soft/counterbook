// SPDX-License-Identifier: MIT
import {
  mappingKeysPoint,
  submissionChecksPoint as accountingChecks,
} from '@counterbook/accounting';
import { actualSourcesPoint } from '@counterbook/budget';
import { contribute, defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import type { BeforeHookRegistration, ServiceContext } from '@counterbook/core';
import { referenceChecksPoint } from '@counterbook/party';
import { and, eq } from 'drizzle-orm';
import {
  billPosted,
  billReversed,
  billServices,
  guardSubmit,
  priceVarianceCheck,
} from './bills.js';
import { documentServices } from './documents.js';
import {
  GRNI_MAPPING,
  VARIANCE_MAPPING,
  lineChecksPoint,
  procurementEvents,
  submissionChecksPoint,
} from './model.js';
import { orderServices } from './orders.js';
import { receiptServices } from './receipts.js';
import * as schema from './schema.js';
import { purchaseOrder } from './schema.js';
import { procurementEndpoints } from './endpoints.js';

export * from './model.js';
export { procurementApprovables } from './approvables.js';
export {
  BILL_BEFORE,
  COMPARISON_STATUSES,
  ISSUED_VARIANCES,
  ORDER_STATUSES,
  QUOTATION_STATUSES,
  RECEIPT_STATUSES,
  REQUISITION_STATUSES,
  RETURN_STATUSES,
  RFQ_STATUSES,
} from './schema.js';

const services = { ...documentServices, ...orderServices, ...receiptServices, ...billServices };

export const procurementServices = services;
export type ProcurementServices = typeof services;

export const procurementRef = pluginRef<'procurement', ProcurementServices>('procurement');
export const procurementMigrations = new URL('../migrations/', import.meta.url);

async function supplierHasOpenOrder(
  ctx: ServiceContext,
  partyId: string,
  role?: string,
): Promise<boolean> {
  if (role && role !== 'supplier') return false;
  const [row] = await ctx.tx
    .select({ id: purchaseOrder.id })
    .from(purchaseOrder)
    .where(
      and(
        eq(purchaseOrder.organizationId, ctx.organizationId),
        eq(purchaseOrder.partyId, partyId),
        eq(purchaseOrder.status, 'open'),
      ),
    )
    .limit(1);
  return Boolean(row);
}

const hooks: BeforeHookRegistration[] = [
  { target: 'accounting.submitDocument', when: 'before', handler: guardSubmit },
];

const SERIES: { id: string; format: string; description: string }[] = [
  { id: 'procurement.requisition', format: 'REQ-{FY}-{seq:5}', description: 'Requisition numbers' },
  {
    id: 'procurement.rfq',
    format: 'RFQ-{FY}-{seq:5}',
    description: 'Request for quotation numbers',
  },
  { id: 'procurement.quotation', format: 'QUO-{FY}-{seq:5}', description: 'Quotation numbers' },
  { id: 'procurement.comparison', format: 'CMP-{FY}-{seq:5}', description: 'Comparison numbers' },
  { id: 'procurement.order', format: 'PO-{FY}-{seq:5}', description: 'Purchase order numbers' },
  { id: 'procurement.receipt', format: 'GRN-{FY}-{seq:5}', description: 'Goods receipt numbers' },
  { id: 'procurement.return', format: 'SRT-{FY}-{seq:5}', description: 'Supplier return numbers' },
];

export function procurement() {
  return definePlugin({
    id: 'procurement',
    version: '0.0.0',
    dependsOn: {
      ledger: '>=0.0.0',
      accounting: '>=0.0.0',
      party: '>=0.0.0',
      item: '>=0.0.0',
      inventory: '>=0.0.0',
      budget: '>=0.0.0',
    },
    schema,
    migrations: { folder: procurementMigrations },
    services,
    events: procurementEvents,
    listeners: [billPosted, billReversed],
    hooks,
    extensibleEntities: [
      'requisition',
      'requisition_line',
      'rfq',
      'quotation',
      'comparison',
      'purchase_order',
      'purchase_order_line',
      'goods_receipt',
    ],
    numberingSeries: SERIES.map((series) =>
      defineNumberingSeries({
        id: series.id,
        defaultFormat: series.format,
        description: series.description,
      }),
    ),
    extensions: {
      submissionChecks: submissionChecksPoint,
      lineChecks: lineChecksPoint,
    },
    contributes: [
      contribute(mappingKeysPoint, {
        key: GRNI_MAPPING,
        subtypes: ['goodsReceivedNotInvoiced'],
        description: 'Goods received that the supplier has not yet billed',
      }),
      contribute(mappingKeysPoint, {
        key: VARIANCE_MAPPING,
        subtypes: ['priceVariance'],
        description:
          'Difference between the order price and the billed price of stock already issued',
      }),
      contribute(actualSourcesPoint, { sourceType: 'procurement.receipt', mode: 'managed' }),
      contribute(actualSourcesPoint, { sourceType: 'procurement.billMatch', mode: 'managed' }),
      contribute(actualSourcesPoint, { sourceType: 'procurement.return', mode: 'managed' }),
      contribute(actualSourcesPoint, { sourceType: 'procurement.variance', mode: 'managed' }),
      contribute(actualSourcesPoint, { sourceType: 'inventory.movement', mode: 'ignore' }),
      contribute(accountingChecks, priceVarianceCheck),
      contribute(referenceChecksPoint, {
        id: 'procurement.orders',
        isReferenced: supplierHasOpenOrder,
      }),
    ],
    permissions: [
      { id: 'procurement.read', description: 'Read procurement documents' },
      { id: 'procurement.request', description: 'Raise and submit requisitions' },
      { id: 'procurement.buy', description: 'Request quotes and place purchase orders' },
      { id: 'procurement.receive', description: 'Receive and reverse goods' },
      { id: 'procurement.bill', description: 'Match supplier bills and returns' },
      { id: 'procurement.configure', description: 'Set procurement tolerances' },
      { id: 'procurement.resume', description: 'Release a held procurement document' },
    ],
    endpoints: procurementEndpoints,
  });
}
