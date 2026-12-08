// SPDX-License-Identifier: MIT
import { mappingKeysPoint } from '@counterbook/accounting';
import { contribute, defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import { referenceChecksPoint } from '@counterbook/item';
import { accountRulesPoint } from '@counterbook/ledger';
import { accountServices } from './accounts.js';
import { locationServices } from './locations.js';
import {
  inventoryEvents,
  issuePurposesPoint,
  MAPPING_KEYS,
  submissionChecksPoint,
} from './model.js';
import { countServices } from './counts.js';
import { itemReferenced, movementServices } from './movements.js';
import { openingServices } from './opening.js';
import { reportServices } from './reports.js';
import { reservationServices } from './reservations.js';
import * as schema from './schema.js';
import type { MovementKind } from './schema.js';
import { transferServices } from './transfers.js';
import { valuationHooks } from './valuation.js';
import { inventoryEndpoints } from './endpoints.js';

export * from './model.js';
export { inventoryApprovables } from './approvables.js';
export { CALLER_KINDS, MovementOutput, MovementLineOutput } from './movements.js';
export { LocationOutput } from './locations.js';
export { ReasonOutput } from './accounts.js';
export { OnHandRow } from './reports.js';
export { TransferOutput } from './transfers.js';
export { ReservationOutput } from './reservations.js';
export { CountOutput } from './counts.js';
export {
  COUNT_STATUSES,
  MOVEMENT_KINDS,
  MOVEMENT_STATUSES,
  RESERVATION_STATUSES,
  TRANSFER_STATUSES,
} from './schema.js';
export type { MovementKind, MovementStatus } from './schema.js';
export {
  flowAddress,
  layerAddress,
  layersAddress,
  locAddress,
  qtyAsset,
  QTY_SCALE,
  reservedAddress,
  STOCK_BOOK,
  transitAddress,
} from './stock.js';

export const services = {
  ...locationServices,
  ...accountServices,
  ...movementServices,
  ...openingServices,
  ...transferServices,
  ...reservationServices,
  ...countServices,
  ...reportServices,
};

export type InventoryServices = typeof services;

export const inventoryRef = pluginRef<'inventory', InventoryServices>('inventory');
export const inventoryMigrations = new URL('../migrations/', import.meta.url);

/** Number series: one per numbered movement kind, plus transfers and counts. */
export type InventorySeries =
  Exclude<MovementKind, 'transferOut' | 'transferIn'> | 'transfer' | 'count';

const DEFAULT_FORMATS: Record<InventorySeries, string> = {
  receipt: 'GRN-{FY}-{seq:5}',
  issue: 'ISS-{FY}-{seq:5}',
  return: 'RTN-{FY}-{seq:5}',
  supplierReturn: 'SRT-{FY}-{seq:5}',
  adjustment: 'ADJ-{FY}-{seq:5}',
  wastage: 'WST-{FY}-{seq:5}',
  opening: 'OPN-{FY}-{seq:5}',
  revaluation: 'REV-{FY}-{seq:5}',
  transfer: 'TRF-{FY}-{seq:5}',
  count: 'CNT-{FY}-{seq:5}',
};

const LABELS: Record<InventorySeries, string> = {
  receipt: 'stock receipts',
  issue: 'stock issues',
  return: 'returns to stock',
  supplierReturn: 'returns to suppliers',
  adjustment: 'stock adjustments',
  wastage: 'wastage',
  opening: 'opening stock',
  revaluation: 'stock revaluations',
  transfer: 'stock transfers',
  count: 'stock counts',
};

export interface InventoryOptions {
  readonly numberFormats?: Partial<Record<InventorySeries, string>>;
}

export function inventory(options: InventoryOptions = {}) {
  const formats = { ...DEFAULT_FORMATS, ...options.numberFormats };
  return definePlugin({
    id: 'inventory',
    version: '0.0.0',
    dependsOn: { ledger: '>=0.0.0', accounting: '>=0.0.0', item: '>=0.0.0' },
    schema,
    migrations: { folder: inventoryMigrations },
    services,
    events: inventoryEvents,
    extensibleEntities: ['location', 'movement', 'movement_line'],
    numberingSeries: (Object.keys(formats) as InventorySeries[]).map((kind) =>
      defineNumberingSeries({
        id: `inventory.${kind}`,
        defaultFormat: formats[kind],
        description: `Numbers of ${LABELS[kind]}`,
      }),
    ),
    extensions: {
      issuePurposes: issuePurposesPoint,
      submissionChecks: submissionChecksPoint,
    },
    contributes: [
      // On-hand can never go negative, in quantity or value.
      contribute(accountRulesPoint, {
        book: 'stock',
        pattern: 'stock:loc:*:item:*',
        bounds: { min: 0n },
      }),
      // A FIFO layer never holds less than nothing.
      contribute(accountRulesPoint, {
        book: 'stock',
        pattern: 'stock:layer:*:*:*',
        bounds: { min: 0n },
      }),
      // Nothing is received or written off beyond what was dispatched.
      contribute(accountRulesPoint, {
        book: 'stock',
        pattern: 'stock:transit:*',
        bounds: { min: 0n },
      }),
      contribute(mappingKeysPoint, {
        key: MAPPING_KEYS.stock,
        subtypes: ['stock'],
        description: 'Default stock account',
      }),
      contribute(mappingKeysPoint, {
        key: MAPPING_KEYS.consumption,
        subtypes: ['expense', 'costOfSales', 'otherExpense'],
        description: 'Cost of stock issued for consumption',
      }),
      contribute(mappingKeysPoint, {
        key: MAPPING_KEYS.adjustment,
        subtypes: ['expense', 'otherExpense', 'income', 'otherIncome', 'costOfSales'],
        description: 'Stock adjustments without an account on their reason',
      }),
      contribute(mappingKeysPoint, {
        key: MAPPING_KEYS.wastage,
        subtypes: ['expense', 'otherExpense', 'costOfSales'],
        description: 'Wastage without an account on its reason',
      }),
      contribute(mappingKeysPoint, {
        key: MAPPING_KEYS.inTransit,
        subtypes: ['stock'],
        description: 'Stock in transit between locations',
      }),
      contribute(referenceChecksPoint, {
        id: 'inventory.movements',
        isReferenced: itemReferenced,
      }),
    ],
    hooks: valuationHooks,
    endpoints: inventoryEndpoints,
    permissions: [
      { id: 'inventory.read', description: 'Read locations, movements and stock' },
      { id: 'inventory.write', description: 'Create, post and reverse stock movements' },
      { id: 'inventory.count', description: 'Run stock counts' },
      {
        id: 'inventory.configure',
        description: 'Configure locations, stock accounts and reasons',
      },
      { id: 'inventory.backdate', description: 'Post a movement before later movements' },
      { id: 'inventory.resume', description: 'Approve or reject held movements' },
    ],
  });
}
