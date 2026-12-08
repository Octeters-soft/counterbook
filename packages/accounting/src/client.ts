// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `accounting` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { accountingEndpoints } from './endpoints.js';
import type { accounting } from './index.js';

/** The wire contract of every `accounting` service that has an endpoint. */
export type AccountingClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof accounting>['services']>,
  typeof accountingEndpoints
>;

/** Pass to `createClient({ plugins: [accountingClient()] })` for `client.accounting`. */
export function accountingClient() {
  return defineClientPlugin<'accounting', AccountingClientApi>('accounting', accountingEndpoints);
}
