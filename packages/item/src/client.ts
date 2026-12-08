// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `item` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { itemEndpoints } from './endpoints.js';
import type { item } from './index.js';

/** The wire contract of every `item` service that has an endpoint. */
export type ItemClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof item>['services']>,
  typeof itemEndpoints
>;

/** Pass to `createClient({ plugins: [itemClient()] })` for `client.item`. */
export function itemClient() {
  return defineClientPlugin<'item', ItemClientApi>('item', itemEndpoints);
}
