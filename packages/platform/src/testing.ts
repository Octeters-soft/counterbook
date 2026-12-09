// SPDX-License-Identifier: MIT

/**
 * Platform's cases for the tenant isolation suite (`@counterbook/test-utils/isolation`).
 * A host merges them with its other plugins' cases.
 */
export const platformIsolationCases = {
  'platform.createOrganization': { exempt: 'system actor only (sign-up)' },
  'platform.pruneGrants': { exempt: 'system actor only (housekeeping)' },
  'platform.verifyApiKey': { exempt: 'system actor only (HTTP resolver); global, no organization' },
  'platform.openApprovalRequest': {
    exempt: 'internal only: called by the approval check inside a submission',
  },
  // Scope types are code; the generator cannot guess one, so aim a real type at A's parent.
  'platform.createScope': {
    input: (a: { id(table: string): string }) => ({
      type: 'branch',
      code: 'Z',
      name: 'Z',
      parentId: a.id('cb_platform.scope'),
    }),
  },
} as const;
