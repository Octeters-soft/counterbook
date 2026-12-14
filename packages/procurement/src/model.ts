// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import type { SubmissionCheck } from '@counterbook/accounting';
import { defineError, defineEvent, extensionPoint, integerInput } from '@counterbook/core';
import { z } from 'zod';

export const ProcurementInvalid = defineError<{ reason: string }>('PROCUREMENT_INVALID', {
  status: 422,
  message: 'The procurement document is not valid: {reason}.',
});
export const ProcurementInvalidTransition = defineError<{
  documentId: string;
  from: string;
  to: string;
}>('PROCUREMENT_INVALID_TRANSITION', {
  status: 409,
  message: 'Document {documentId} cannot move from {from} to {to}.',
});
export const ProcurementVersionConflict = defineError<{ documentId: string }>(
  'PROCUREMENT_VERSION_CONFLICT',
  {
    status: 409,
    message: 'Document {documentId} changed since it was read; read it again and retry.',
  },
);
export const ProcurementOverReceipt = defineError<{ orderLineId: string; quantity: string }>(
  'PROCUREMENT_OVER_RECEIPT',
  {
    status: 422,
    message:
      'Receiving {quantity} in total on order line {orderLineId} would exceed the ordered quantity and its tolerance.',
  },
);
export const ProcurementOverbilled = defineError<{ lineId: string; quantity: string }>(
  'PROCUREMENT_OVERBILLED',
  {
    status: 422,
    message:
      'Billing {quantity} on line {lineId} would exceed the received or ordered quantity and its tolerance.',
  },
);
export const ProcurementJustificationRequired = defineError<{ rfqLineId: string }>(
  'PROCUREMENT_JUSTIFICATION_REQUIRED',
  {
    status: 422,
    message:
      'The quotation chosen for request-for-quotation line {rfqLineId} is expired or not the lowest; give a justification.',
  },
);
export const ProcurementQuotationExpired = defineError<{ quotationId: string }>(
  'PROCUREMENT_QUOTATION_EXPIRED',
  { status: 422, message: 'Quotation {quotationId} has expired.' },
);
export const ProcurementOrderClosed = defineError<{ orderId: string }>('PROCUREMENT_ORDER_CLOSED', {
  status: 409,
  message: 'Purchase order {orderId} is not open, so it cannot be changed, received or billed.',
});
export const ProcurementSupplierRequired = defineError<{ partyId?: string }>(
  'PROCUREMENT_SUPPLIER_REQUIRED',
  {
    status: 422,
    message: (p) =>
      p.partyId
        ? `Party ${p.partyId} is not an active supplier; give it the supplier role first.`
        : 'A supplier is required.',
  },
);
export const ProcurementSupplierBlocked = defineError<{ partyId: string }>(
  'PROCUREMENT_SUPPLIER_BLOCKED',
  { status: 422, message: 'Supplier {partyId} is blocked.' },
);

export const requisitionApproved = defineEvent({
  type: 'procurement.requisition.approved',
  version: 1,
  schema: z.object({ requisitionId: z.string(), number: z.string().nullable() }),
});
export const comparisonApproved = defineEvent({
  type: 'procurement.comparison.approved',
  version: 1,
  schema: z.object({
    comparisonId: z.string(),
    number: z.string().nullable(),
    orderIds: z.array(z.string()),
  }),
});
export const orderOpened = defineEvent({
  type: 'procurement.order.opened',
  version: 1,
  schema: z.object({
    orderId: z.string(),
    number: z.string().nullable(),
    partyId: z.string(),
    revision: z.number().int(),
  }),
});
export const orderClosed = defineEvent({
  type: 'procurement.order.closed',
  version: 1,
  schema: z.object({ orderId: z.string(), number: z.string().nullable() }),
});
export const receiptPosted = defineEvent({
  type: 'procurement.receipt.posted',
  version: 1,
  schema: z.object({
    receiptId: z.string(),
    number: z.string().nullable(),
    orderId: z.string().nullable(),
  }),
});
export const billMatched = defineEvent({
  type: 'procurement.bill.matched',
  version: 1,
  schema: z.object({ billId: z.string(), matchId: z.string(), amount: z.string() }),
});
export const returnPosted = defineEvent({
  type: 'procurement.return.posted',
  version: 1,
  schema: z.object({
    returnId: z.string(),
    receiptId: z.string(),
    debitNoteId: z.string().nullable(),
  }),
});

export const procurementEvents = {
  requisitionApproved,
  comparisonApproved,
  orderOpened,
  orderClosed,
  receiptPosted,
  billMatched,
  returnPosted,
};

export const submissionChecksPoint = extensionPoint<SubmissionCheck>(
  'procurement.submissionChecks',
  { cardinality: 'many' },
);

export interface LineView {
  readonly documentType: string;
  readonly itemId: string | null;
  readonly accountId: string | null;
  readonly taxCategory: string | null;
  readonly dimensions: Record<string, string>;
}

export interface LineCheck {
  readonly id: string;
  check(ctx: ServiceContext, line: LineView): Promise<void>;
}

export const lineChecksPoint = extensionPoint<LineCheck>('procurement.lineChecks', {
  cardinality: 'many',
});

export const GRNI_MAPPING = 'procurement.goodsReceivedNotInvoiced';
export const VARIANCE_MAPPING = 'procurement.priceVariance';
export const CONSUMPTION_MAPPING = 'inventory.consumption';

export const Id = z.uuid();
export const IsoDate = z.iso.date();
export const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
export const Qty = z
  .string()
  .regex(/^\d{1,14}(\.\d{1,12})?$/, 'a non-negative decimal with up to 12 places');
export const Money = integerInput().pipe(z.bigint().positive());
