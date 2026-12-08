// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from 'counterbook';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const dummyEndpoints = [
  { method: 'POST', path: '/contacts', service: 'createContact' },
  { method: 'GET', path: '/contacts/:id', service: 'getContact' },
  { method: 'POST', path: '/contacts/erase', service: 'eraseContact' },
] as const satisfies readonly EndpointDefinition[];
