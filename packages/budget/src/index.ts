// SPDX-License-Identifier: MIT
import { contribute, defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import { postingGuardsPoint } from '@counterbook/ledger';
import { assertClaim } from './engine.js';
import { glActuals, thresholdListener } from './listen.js';
import { actualSourcesPoint, budgetEvents, submissionChecksPoint } from './model.js';
import * as schema from './schema.js';
import { services } from './services.js';
import { budgetEndpoints } from './endpoints.js';

export * from './model.js';
export { budgetApprovables } from './approvables.js';
export { BUDGET_STATUSES, COMMITMENT_STATUSES, POLICIES, STAGES } from './schema.js';
export type { BudgetStatus, Policy, PolicyAction, Stage } from './schema.js';

export const budgetServices = services;
export type BudgetServices = typeof services;

export const budgetRef = pluginRef<'budget', BudgetServices>('budget');
export const budgetMigrations = new URL('../migrations/', import.meta.url);

export function budget() {
  return definePlugin({
    id: 'budget',
    version: '0.0.0',
    dependsOn: { ledger: '>=0.0.0', accounting: '>=0.0.0' },
    schema,
    migrations: { folder: budgetMigrations },
    services,
    events: budgetEvents,
    listeners: [glActuals, thresholdListener],
    extensibleEntities: ['budget', 'budget_line'],
    numberingSeries: [
      defineNumberingSeries({
        id: 'budget.budget',
        defaultFormat: 'BDG-{FY}-{seq:5}',
        description: 'Budget numbers',
      }),
    ],
    extensions: {
      actualSources: actualSourcesPoint,
      submissionChecks: submissionChecksPoint,
    },
    contributes: [
      contribute(postingGuardsPoint, {
        id: 'budget.writer',
        books: ['budget'],
        check: (ctx, proposal) => assertClaim(ctx, proposal.reference),
      }),
    ],
    endpoints: budgetEndpoints,
    permissions: [
      { id: 'budget.read', description: 'Read budgets and the budget report' },
      { id: 'budget.write', description: 'Draft budgets and record commitments and actuals' },
      { id: 'budget.approve', description: 'Approve, resume and close budgets' },
      { id: 'budget.override', description: 'Pass a stop, or cut a line below what is spoken for' },
    ],
  });
}
