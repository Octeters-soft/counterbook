// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const budgetEndpoints = [
  { method: 'POST', path: '/budget/budgets', service: 'createBudget' },
  { method: 'POST', path: '/budget/budgets/update', service: 'updateDraft' },
  { method: 'POST', path: '/budget/budgets/submit', service: 'submitBudget' },
  { method: 'POST', path: '/budget/budgets/resume', service: 'resumeBudget' },
  { method: 'POST', path: '/budget/budgets/revise', service: 'reviseBudget' },
  { method: 'POST', path: '/budget/budgets/policy', service: 'setBudgetPolicy' },
  { method: 'POST', path: '/budget/budgets/close', service: 'closeBudget' },
  { method: 'POST', path: '/budget/budgets/get', service: 'getBudget' },
  { method: 'POST', path: '/budget/budgets/list', service: 'listBudgets' },
  { method: 'POST', path: '/budget/check', service: 'check' },
  { method: 'POST', path: '/budget/commit', service: 'commit' },
  { method: 'POST', path: '/budget/consume', service: 'consume' },
  { method: 'POST', path: '/budget/consume/reverse', service: 'reverseConsumption' },
  { method: 'POST', path: '/budget/release', service: 'releaseCommitment' },
  { method: 'POST', path: '/budget/report', service: 'budgetReport' },
] as const satisfies readonly EndpointDefinition[];
