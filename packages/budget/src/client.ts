// SPDX-License-Identifier: MIT
/*
 * The browser-safe client of the `budget` plugin. Only type imports may reach
 * server code from here, so a bundle holds the endpoint list and nothing else.
 */
import { defineClientPlugin } from '@counterbook/client';
import type { ClientApiOf } from '@counterbook/core';
import { budgetEndpoints } from './endpoints.js';
import type { budget } from './index.js';

/** The wire contract of every `budget` service that has an endpoint. */
export type BudgetClientApi = ClientApiOf<
  NonNullable<ReturnType<typeof budget>['services']>,
  typeof budgetEndpoints
>;

/** Pass to `createClient({ plugins: [budgetClient()] })` for `client.budget`. */
export function budgetClient() {
  return defineClientPlugin<'budget', BudgetClientApi>('budget', budgetEndpoints);
}
