// SPDX-License-Identifier: MIT
import type { ApprovableDocuments } from '@counterbook/accounting';
import { pluginRef } from '@counterbook/core';
import { submissionChecksPoint } from './model.js';
import type { resumeBudget } from './services.js';

const BUDGET = 'budget.budget';
const self = pluginRef<'budget', { resumeBudget: typeof resumeBudget }>('budget');

function documentOf(input: unknown) {
  const id = (input as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? { documentType: BUDGET, documentId: id } : null;
}

/**
 * Budgets and their revisions under an approvals engine: pass it to
 * `platform({ approvals: { documents: [budgetApprovables] } })`.
 */
export const budgetApprovables: ApprovableDocuments = {
  plugin: 'budget',
  documentTypes: [BUDGET],
  checks: submissionChecksPoint,
  resumeServices: [{ service: 'budget.resumeBudget', documentOf }],
  cancelServices: [],
  async resume(ctx, input) {
    await ctx.plugin(self).resumeBudget({
      id: input.documentId,
      decision: input.outcome,
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
    });
  },
};
