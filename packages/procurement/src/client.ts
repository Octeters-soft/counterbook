// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `procurement` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { procurementEndpoints } from './endpoints.js';
import type { procurement } from './index.js';

/** The wire contract of every `procurement` service that has an endpoint. */
export type ProcurementClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof procurement>['services']>,
  typeof procurementEndpoints
>;

/** Pass to `createClient({ plugins: [procurementClient()] })` for `client.procurement`. */
export function procurementClient() {
  return defineClientPlugin<'procurement', ProcurementClientApi>(
    'procurement',
    procurementEndpoints,
  );
}
