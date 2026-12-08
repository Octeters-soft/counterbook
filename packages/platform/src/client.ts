// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `platform` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { platformEndpoints } from './endpoints.js';
import type { platform } from './index.js';

/** The wire contract of every `platform` service that has an endpoint. */
export type PlatformClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof platform>['services']>,
  typeof platformEndpoints
>;

/** Pass to `createClient({ plugins: [platformClient()] })` for `client.platform`. */
export function platformClient() {
  return defineClientPlugin<'platform', PlatformClientApi>('platform', platformEndpoints);
}
