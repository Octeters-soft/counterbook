// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `events-agency` plugin. Only type imports may
 * reach server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from 'counterbook/client';
import type { ClientPlugin } from 'counterbook/client';
import type { ClientApiOf } from 'counterbook';
import { eventsAgencyEndpoints } from './endpoints.js';
import type { eventsAgency } from './index.js';

/** The wire contract of every `events-agency` service that has an endpoint. */
export type EventsAgencyClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof eventsAgency>['services']>,
  typeof eventsAgencyEndpoints
>;

/** Pass to `createClient({ plugins: [eventsAgencyClient()] })` for `client['events-agency']`. */
export function eventsAgencyClient(): ClientPlugin<'events-agency', EventsAgencyClientApi> {
  return defineClientPlugin<'events-agency', EventsAgencyClientApi>(
    'events-agency',
    eventsAgencyEndpoints,
  );
}
