// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from 'counterbook';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const eventsAgencyEndpoints = [
  { method: 'POST', path: '/events-agency/bookings', service: 'createBooking' },
  { method: 'POST', path: '/events-agency/bookings/list', service: 'listBookings' },
  { method: 'POST', path: '/events-agency/bookings/invoice', service: 'invoiceBooking' },
  {
    method: 'POST',
    path: '/events-agency/bookings/forfeit-deposit',
    service: 'forfeitDeposit',
  },
  { method: 'POST', path: '/events-agency/quotes', service: 'createQuote' },
  { method: 'POST', path: '/events-agency/quotes/submit', service: 'submitQuote' },
  { method: 'POST', path: '/events-agency/quotes/resume', service: 'resumeQuote' },
  { method: 'POST', path: '/events-agency/quotes/accept', service: 'acceptQuote' },
  { method: 'GET', path: '/events-agency/quotes/:id', service: 'getQuote' },
] as const satisfies readonly EndpointDefinition[];
