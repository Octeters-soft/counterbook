// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import type { AccountRef, SubmissionCheck } from '@counterbook/accounting';
import { z } from 'zod';

export const InventoryLocationNotFound = defineError<{ locationId: string }>(
  'INVENTORY_LOCATION_NOT_FOUND',
  { status: 404, message: 'Inventory location {locationId} was not found.' },
);
export const InventoryLocationInactive = defineError<{ locationId: string }>(
  'INVENTORY_LOCATION_INACTIVE',
  { status: 422, message: 'Inventory location {locationId} is inactive.' },
);
export const InventoryMovementNotFound = defineError<{ movementId: string }>(
  'INVENTORY_MOVEMENT_NOT_FOUND',
  { status: 404, message: 'Stock movement {movementId} was not found.' },
);
export const InventoryItemNotTracked = defineError<{ itemId: string }>(
  'INVENTORY_ITEM_NOT_TRACKED',
  { status: 422, message: 'Item {itemId} is not tracked in inventory.' },
);
export const InventoryInsufficientStock = defineError<{
  locationId: string;
  itemId: string;
}>('INVENTORY_INSUFFICIENT_STOCK', {
  status: 422,
  message: 'There is not enough stock of item {itemId} at location {locationId}.',
});
export const InventoryValuationLocked = defineError<{ itemId: string }>(
  'INVENTORY_VALUATION_LOCKED',
  {
    status: 409,
    message: 'The valuation method of item {itemId} cannot change while it has stock on hand.',
  },
);
export const InventoryValuationUnsupported = defineError<{ itemId: string; method: string }>(
  'INVENTORY_VALUATION_UNSUPPORTED',
  { status: 422, message: 'The valuation method {method} of item {itemId} is not supported.' },
);
export const InventoryNoCost = defineError<{ itemId: string }>('INVENTORY_NO_COST', {
  status: 422,
  message: 'No cost is known for item {itemId}. Give a unit cost or a value.',
});
export const InventoryPrecision = defineError<{ itemId: string; quantity: string }>(
  'INVENTORY_PRECISION',
  {
    status: 422,
    message:
      'The quantity {quantity} of item {itemId} has more decimal places than inventory supports.',
  },
);
export const InventoryInvalid = defineError<{ reason: string }>('INVENTORY_INVALID', {
  status: 422,
  message: 'The inventory request is invalid: {reason}.',
});
export const InventoryInvalidTransition = defineError<{
  movementId: string;
  from: string;
  to: string;
}>('INVENTORY_INVALID_TRANSITION', {
  status: 409,
  message: 'Stock movement {movementId} cannot move from {from} to {to}.',
});
export const InventoryTransferNotFound = defineError<{ transferId: string }>(
  'INVENTORY_TRANSFER_NOT_FOUND',
  { status: 404, message: 'Stock transfer {transferId} was not found.' },
);
export const InventoryCountNotFound = defineError<{ stockCountId: string }>(
  'INVENTORY_COUNT_NOT_FOUND',
  { status: 404, message: 'Stock count {stockCountId} was not found.' },
);
export const InventoryVersionConflict = defineError<{ id: string }>('INVENTORY_VERSION_CONFLICT', {
  status: 409,
  message: 'Record {id} has changed since you loaded it. Reload it and try again.',
});
export const InventoryCountPending = defineError<{ itemId: string; stockCountId: string }>(
  'INVENTORY_COUNT_PENDING',
  {
    status: 409,
    message: 'Item {itemId} is on stock count {stockCountId}, which is waiting for approval.',
  },
);
/** The code is unprefixed, like `PERIOD_CLOSED`. */
export const StockBackdated = defineError<{
  locationId: string;
  itemId: string;
  latest: string;
}>('STOCK_BACKDATED', {
  status: 422,
  message:
    'Item {itemId} at location {locationId} already has a movement dated {latest}, so this one cannot be dated earlier.',
});

/** Where an issue's cost goes. `consumption` is built in. */
export interface IssuePurpose {
  readonly id: string;
  /** The debit account. Defaults to the `inventory.consumption` mapping. */
  readonly account?: AccountRef;
  readonly requiredDimensions?: readonly string[];
  /**
   * Builds the debit lines instead of `account`. They must add up to the issue's total value;
   * inventory always posts the credit to stock.
   */
  counterLines?(ctx: ServiceContext, issue: IssueForPurpose): Promise<readonly CounterLine[]>;
}

export interface IssueForPurpose {
  readonly movementId: string;
  readonly locationId: string;
  readonly postingDate: string;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly lines: readonly {
    readonly itemId: string;
    readonly quantityInStockUnit: string;
    readonly value: bigint;
    readonly dimensions: Readonly<Record<string, string>>;
  }[];
}

export interface CounterLine {
  readonly account: AccountRef;
  readonly amount: bigint;
  readonly dimensions?: Readonly<Record<string, string>>;
  readonly memo?: string;
}

export const issuePurposesPoint = extensionPoint<IssuePurpose>('inventory.issuePurposes', {
  cardinality: 'many',
});
export const submissionChecksPoint = extensionPoint<SubmissionCheck>('inventory.submissionChecks', {
  cardinality: 'many',
});

export const BUILT_IN_PURPOSES: readonly IssuePurpose[] = [{ id: 'consumption' }];

/** Mapping keys inventory declares to accounting. */
export const MAPPING_KEYS = {
  stock: 'inventory.stock',
  consumption: 'inventory.consumption',
  adjustment: 'inventory.adjustment',
  wastage: 'inventory.wastage',
  inTransit: 'inventory.inTransit',
} as const;

const movementLines = z.array(
  z.object({ itemId: z.string(), quantityInStockUnit: z.string(), value: z.string() }),
);

export const movementPosted = defineEvent({
  type: 'inventory.movement.posted',
  version: 1,
  schema: z.object({
    movementId: z.string(),
    kind: z.string(),
    direction: z.enum(['in', 'out']),
    locationId: z.string(),
    postingDate: z.string(),
    lines: movementLines,
  }),
});

export const movementHeld = defineEvent({
  type: 'inventory.movement.held',
  version: 1,
  schema: z.object({ movementId: z.string(), reason: z.string().nullable() }),
});

export const movementReversed = defineEvent({
  type: 'inventory.movement.reversed',
  version: 1,
  schema: z.object({ movementId: z.string(), reversalId: z.string() }),
});

export const inventoryRevalued = defineEvent({
  type: 'inventory.stock.revalued',
  version: 1,
  schema: z.object({ movementId: z.string(), locationId: z.string(), value: z.string() }),
});

/** The backdating override was used; `value` is today's correction at the location. */
export const inventoryBackdated = defineEvent({
  type: 'inventory.stock.backdated',
  version: 1,
  schema: z.object({
    movementId: z.string(),
    locationId: z.string(),
    itemId: z.string(),
    revaluationId: z.string(),
    value: z.string(),
  }),
});

export const transferDispatched = defineEvent({
  type: 'inventory.transfer.dispatched',
  version: 1,
  schema: z.object({ transferId: z.string(), movementId: z.string(), value: z.string() }),
});

export const transferReceived = defineEvent({
  type: 'inventory.transfer.received',
  version: 1,
  schema: z.object({ transferId: z.string(), movementId: z.string(), value: z.string() }),
});

export const transferClosed = defineEvent({
  type: 'inventory.transfer.closed',
  version: 1,
  schema: z.object({ transferId: z.string(), writtenOff: z.string() }),
});

export const countPosted = defineEvent({
  type: 'inventory.count.posted',
  version: 1,
  schema: z.object({
    stockCountId: z.string(),
    gainMovementId: z.string().nullable(),
    lossMovementId: z.string().nullable(),
  }),
});

export const inventoryEvents = {
  movementPosted,
  movementHeld,
  movementReversed,
  inventoryRevalued,
  inventoryBackdated,
  transferDispatched,
  transferReceived,
  transferClosed,
  countPosted,
};
