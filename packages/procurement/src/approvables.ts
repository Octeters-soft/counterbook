// SPDX-License-Identifier: MIT
import type { ApprovableDocuments } from '@counterbook/accounting';
import { pluginRef } from '@counterbook/core';
import type { documentServices } from './documents.js';
import { submissionChecksPoint } from './model.js';
import type { orderServices } from './orders.js';

const REQUISITION = 'procurement.requisition';
const COMPARISON = 'procurement.comparison';
const ORDER = 'procurement.order';
const self = pluginRef<
  'procurement',
  Pick<typeof documentServices, 'resumeRequisition' | 'resumeComparison'> &
    Pick<typeof orderServices, 'resumeOrder'>
>('procurement');

const byId = (documentType: string) => (input: unknown) => {
  const id = (input as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? { documentType, documentId: id } : null;
};

/**
 * Requisitions, quotation comparisons and purchase orders under an approvals engine:
 * pass it to `platform({ approvals: { documents: [procurementApprovables] } })`.
 */
export const procurementApprovables: ApprovableDocuments = {
  plugin: 'procurement',
  documentTypes: [REQUISITION, COMPARISON, ORDER],
  checks: submissionChecksPoint,
  resumeServices: [
    { service: 'procurement.resumeRequisition', documentOf: byId(REQUISITION) },
    { service: 'procurement.resumeComparison', documentOf: byId(COMPARISON) },
    { service: 'procurement.resumeOrder', documentOf: byId(ORDER) },
  ],
  cancelServices: [
    { service: 'procurement.cancelRequisition', documentOf: byId(REQUISITION) },
    { service: 'procurement.cancelOrder', documentOf: byId(ORDER) },
  ],
  async resume(ctx, input) {
    const call = {
      id: input.documentId,
      decision: input.outcome,
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
    };
    const api = ctx.plugin(self);
    if (input.documentType === REQUISITION) await api.resumeRequisition(call);
    else if (input.documentType === COMPARISON) await api.resumeComparison(call);
    else await api.resumeOrder(call);
  },
};
