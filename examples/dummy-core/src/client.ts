// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `dummy` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from 'counterbook/client';
import type { ClientPlugin } from 'counterbook/client';
import type { ClientApiOf } from 'counterbook';
import { dummyEndpoints } from './endpoints.js';
import type { dummyCore } from './index.js';

/** The wire contract of every `dummy` service that has an endpoint. */
export type DummyClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof dummyCore>['services']>,
  typeof dummyEndpoints
>;

/** Pass to `createClient({ plugins: [dummyClient()] })` for `client.dummy`. */
export function dummyClient(): ClientPlugin<'dummy', DummyClientApi> {
  return defineClientPlugin<'dummy', DummyClientApi>('dummy', dummyEndpoints);
}
