// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const partyEndpoints = [
  { method: 'POST', path: '/party/parties', service: 'create' },
  { method: 'GET', path: '/party/parties/:partyId', service: 'get' },
  { method: 'POST', path: '/party/parties/list', service: 'list' },
  { method: 'POST', path: '/party/parties/update', service: 'update' },
  { method: 'POST', path: '/party/parties/status', service: 'setStatus' },
  { method: 'POST', path: '/party/parties/delete', service: 'delete' },
  { method: 'POST', path: '/party/parties/erase', service: 'erasePersonalData' },
  { method: 'POST', path: '/party/roles', service: 'addRole' },
  { method: 'POST', path: '/party/roles/update', service: 'updateRole' },
  { method: 'POST', path: '/party/roles/remove', service: 'removeRole' },
  { method: 'POST', path: '/party/contacts', service: 'addContact' },
  { method: 'POST', path: '/party/contacts/update', service: 'updateContact' },
  { method: 'POST', path: '/party/contacts/remove', service: 'removeContact' },
  { method: 'POST', path: '/party/addresses', service: 'addAddress' },
  { method: 'POST', path: '/party/addresses/remove', service: 'removeAddress' },
  { method: 'POST', path: '/party/tax-identifiers', service: 'addTaxIdentifier' },
  { method: 'POST', path: '/party/tax-identifiers/remove', service: 'removeTaxIdentifier' },
  { method: 'POST', path: '/party/tax-identifiers/find', service: 'findByTaxIdentifier' },
  { method: 'POST', path: '/party/payout-methods', service: 'addPayoutMethod' },
  {
    method: 'POST',
    path: '/party/payout-methods/deactivate',
    service: 'deactivatePayoutMethod',
  },
] as const satisfies readonly EndpointDefinition[];
