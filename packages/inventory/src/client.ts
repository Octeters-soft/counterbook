// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `inventory` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { inventoryEndpoints } from './endpoints.js';
import type { inventory } from './index.js';

/** The wire contract of every `inventory` service that has an endpoint. */
export type InventoryClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof inventory>['services']>,
  typeof inventoryEndpoints
>;

/** Pass to `createClient({ plugins: [inventoryClient()] })` for `client.inventory`. */
export function inventoryClient() {
  return defineClientPlugin<'inventory', InventoryClientApi>('inventory', inventoryEndpoints);
}
