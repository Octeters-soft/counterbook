// SPDX-License-Identifier: MIT
import type { ApprovableDocuments } from 'counterbook/accounting';
import { pluginRef } from 'counterbook';
import { QUOTE, quoteChecksPoint } from './quotes.js';
import type { quoteServices } from './quotes.js';

const self = pluginRef<'events-agency', Pick<typeof quoteServices, 'resumeQuote'>>('events-agency');

function documentOf(input: unknown) {
  const id = (input as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? { documentType: QUOTE, documentId: id } : null;
}

/**
 * Quotes under platform's approval rules: a consumer hooks approvals onto its own
 * document type.
 */
export const eventsAgencyApprovables: ApprovableDocuments = {
  plugin: 'events-agency',
  documentTypes: [QUOTE],
  checks: quoteChecksPoint,
  resumeServices: [{ service: 'events-agency.resumeQuote', documentOf }],
  cancelServices: [],
  async resume(ctx, input) {
    await ctx.plugin(self).resumeQuote({
      id: input.documentId,
      decision: input.outcome,
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
    });
  },
};
