// SPDX-License-Identifier: MIT
import { pluginRef } from '@counterbook/core';
import { DOCUMENT_TYPES } from './documents.js';
import type { documentServices } from './documents.js';
import { submissionChecksPoint } from './model.js';
import type { ApprovableDocuments } from './model.js';

const self = pluginRef<'accounting', Pick<typeof documentServices, 'resumeSubmission'>>(
  'accounting',
);

function documentOf(input: unknown) {
  const i = input as { documentType?: unknown; id?: unknown } | null;
  return typeof i?.documentType === 'string' && typeof i.id === 'string'
    ? { documentType: i.documentType, documentId: i.id }
    : null;
}

/**
 * Accounting documents under an approvals engine: pass it to
 * `platform({ approvals: { documents: [accountingApprovables] } })`.
 */
export const accountingApprovables: ApprovableDocuments = {
  plugin: 'accounting',
  documentTypes: DOCUMENT_TYPES,
  checks: submissionChecksPoint,
  resumeServices: [{ service: 'accounting.resumeSubmission', documentOf }],
  cancelServices: [{ service: 'accounting.cancelDocument', documentOf }],
  async resume(ctx, input) {
    await ctx.plugin(self).resumeSubmission({
      documentType: input.documentType as (typeof DOCUMENT_TYPES)[number],
      id: input.documentId,
      outcome: input.outcome,
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
    });
  },
};
