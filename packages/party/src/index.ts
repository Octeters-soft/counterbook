// SPDX-License-Identifier: MIT
import { defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import {
  identifierTypesPoint,
  partyEvents,
  payoutMethodTypesPoint,
  referenceChecksPoint,
  rolesPoint,
  validatorsPoint,
} from './model.js';
import * as schema from './schema.js';
import { services } from './services.js';
import type { PartyServices } from './services.js';
import { partyEndpoints } from './endpoints.js';

export * from './model.js';
export { PartyOutput, PartySummary } from './read.js';
export type { PartyServices } from './services.js';

export const partyRef = pluginRef<'party', PartyServices>('party');

export const partyMigrations = new URL('../migrations/', import.meta.url);

export interface PartyOptions {
  readonly codeFormat?: string;
}

export function party(options: PartyOptions = {}) {
  return definePlugin({
    id: 'party',
    version: '0.0.0',
    schema,
    migrations: { folder: partyMigrations },
    services,
    events: partyEvents,
    extensibleEntities: [{ name: 'party', pii: true }],
    numberingSeries: [
      defineNumberingSeries({
        id: 'party.code',
        defaultFormat: options.codeFormat ?? 'P-{seq:5}',
        description: 'Party codes',
      }),
    ],
    extensions: {
      roles: rolesPoint,
      identifierTypes: identifierTypesPoint,
      payoutMethodTypes: payoutMethodTypesPoint,
      validators: validatorsPoint,
      referenceChecks: referenceChecksPoint,
    },
    endpoints: partyEndpoints,
    permissions: [
      { id: 'party.read', description: 'Read parties (without personal data)' },
      { id: 'party.readPersonal', description: 'Read personal data of parties' },
      { id: 'party.write', description: 'Create and change parties' },
      { id: 'party.configure', description: 'Configure party settings' },
      { id: 'party.erase', description: "Erase a party's personal data" },
    ],
  });
}
