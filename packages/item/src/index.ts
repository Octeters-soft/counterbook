// SPDX-License-Identifier: MIT
import { defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import { itemEvents, itemTypesPoint, referenceChecksPoint } from './model.js';
import * as schema from './schema.js';
import { services } from './services.js';
import type { ItemServices } from './services.js';
import { itemEndpoints } from './endpoints.js';

export * from './model.js';
export type { ItemServices };

export const itemRef = pluginRef<'item', ItemServices>('item');
export const itemMigrations = new URL('../migrations/', import.meta.url);

export function item() {
  return definePlugin({
    id: 'item',
    version: '0.0.0',
    schema,
    migrations: { folder: itemMigrations },
    services,
    events: itemEvents,
    extensibleEntities: ['item'],
    numberingSeries: [
      defineNumberingSeries({
        id: 'item.code',
        defaultFormat: 'IT-{seq:5}',
        description: 'Item codes',
      }),
    ],
    extensions: {
      types: itemTypesPoint,
      referenceChecks: referenceChecksPoint,
    },
    endpoints: itemEndpoints,
    permissions: [
      { id: 'item.read', description: 'Read items, units and prices' },
      { id: 'item.write', description: 'Create and change items, conversions and prices' },
      {
        id: 'item.configure',
        description: 'Configure units, categories and the default valuation',
      },
    ],
  });
}
