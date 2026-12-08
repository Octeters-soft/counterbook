// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const ledgerEndpoints = [
  { method: 'POST', path: '/ledger/transactions', service: 'post' },
  { method: 'POST', path: '/ledger/transactions/reverse', service: 'reverse' },
  { method: 'GET', path: '/ledger/transactions/:id', service: 'getTransaction' },
  { method: 'POST', path: '/ledger/holds', service: 'hold' },
  { method: 'POST', path: '/ledger/holds/commit', service: 'commitHold' },
  { method: 'POST', path: '/ledger/holds/void', service: 'voidHold' },
  { method: 'POST', path: '/ledger/balance', service: 'getBalance' },
  { method: 'POST', path: '/ledger/balances', service: 'balances' },
] as const satisfies readonly EndpointDefinition[];
