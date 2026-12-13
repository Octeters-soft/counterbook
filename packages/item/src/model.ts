// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { z } from 'zod';

export const ItemNotFound = defineError<{ itemId: string }>('ITEM_NOT_FOUND', {
  status: 404,
  message: 'Item {itemId} was not found.',
});
export const ItemUnitNotFound = defineError<{ unitId: string }>('ITEM_UNIT_NOT_FOUND', {
  status: 404,
  message: 'Unit {unitId} was not found.',
});
export const ItemCategoryNotFound = defineError<{ categoryId: string }>('ITEM_CATEGORY_NOT_FOUND', {
  status: 404,
  message: 'Item category {categoryId} was not found.',
});
export const ItemInvalid = defineError<{ reason: string }>('ITEM_INVALID', {
  status: 422,
  message: 'The item is invalid: {reason}.',
});
export const ItemReferenced = defineError<{ itemId: string }>('ITEM_REFERENCED', {
  status: 409,
  message: 'Item {itemId} cannot be deleted because other records refer to it.',
});

export const VALUATION_METHODS = ['movingAverage', 'fifo'] as const;
export type ValuationMethod = (typeof VALUATION_METHODS)[number];

export interface ItemType {
  readonly id: string;
  readonly label: string;
  readonly tracked: boolean;
}

export const BUILT_IN_ITEM_TYPES: readonly ItemType[] = [
  { id: 'stock', label: 'Stock', tracked: true },
  { id: 'nonStock', label: 'Non-stock', tracked: false },
  { id: 'service', label: 'Service', tracked: false },
  { id: 'asset', label: 'Asset', tracked: false },
];

export interface ItemReferenceCheck {
  readonly id: string;
  isReferenced(ctx: ServiceContext, itemId: string): Promise<boolean>;
}

export const itemTypesPoint = extensionPoint<ItemType>('item.types', { cardinality: 'many' });
export const referenceChecksPoint = extensionPoint<ItemReferenceCheck>('item.referenceChecks', {
  cardinality: 'many',
});

export const itemCreated = defineEvent({
  type: 'item.item.created',
  version: 1,
  schema: z.object({ itemId: z.string(), code: z.string(), type: z.string() }),
});

export const itemPriceRecorded = defineEvent({
  type: 'item.price.recorded',
  version: 1,
  schema: z.object({
    itemId: z.string(),
    priceId: z.string(),
    supplierPartyId: z.string().nullable(),
    amount: z.string(),
    currency: z.string(),
    effectiveDate: z.string(),
  }),
});

export const itemEvents = { itemCreated, itemPriceRecorded };
