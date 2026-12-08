// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `party` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { partyEndpoints } from './endpoints.js';
import type { party } from './index.js';

/** The wire contract of every `party` service that has an endpoint. */
export type PartyClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof party>['services']>,
  typeof partyEndpoints
>;

/** Pass to `createClient({ plugins: [partyClient()] })` for `client.party`. */
export function partyClient() {
  return defineClientPlugin<'party', PartyClientApi>('party', partyEndpoints);
}
