// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `ledger` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { ledgerEndpoints } from './endpoints.js';
import type { ledger } from './index.js';

/** The wire contract of every `ledger` service that has an endpoint. */
export type LedgerClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof ledger>['services']>,
  typeof ledgerEndpoints
>;

/** Pass to `createClient({ plugins: [ledgerClient()] })` for `client.ledger`. */
export function ledgerClient() {
  return defineClientPlugin<'ledger', LedgerClientApi>('ledger', ledgerEndpoints);
}
