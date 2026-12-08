// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const itemEndpoints = [
  { method: 'POST', path: '/item/valuation-default', service: 'setDefaultValuationMethod' },
  { method: 'POST', path: '/item/units', service: 'createUnit' },
  { method: 'POST', path: '/item/units/list', service: 'listUnits' },
  { method: 'POST', path: '/item/units/conversions', service: 'setUnitConversion' },
  { method: 'POST', path: '/item/units/conversions/remove', service: 'removeUnitConversion' },
  { method: 'POST', path: '/item/categories', service: 'createCategory' },
  { method: 'POST', path: '/item/categories/update', service: 'updateCategory' },
  { method: 'POST', path: '/item/categories/list', service: 'listCategories' },
  { method: 'POST', path: '/item/items', service: 'createItem' },
  { method: 'POST', path: '/item/items/update', service: 'updateItem' },
  { method: 'POST', path: '/item/items/get', service: 'getItem' },
  { method: 'POST', path: '/item/items/list', service: 'listItems' },
  { method: 'POST', path: '/item/items/delete', service: 'deleteItem' },
  { method: 'POST', path: '/item/items/conversions', service: 'setItemUnitConversion' },
  { method: 'POST', path: '/item/items/conversions/remove', service: 'removeItemUnitConversion' },
  { method: 'POST', path: '/item/convert', service: 'convert' },
  { method: 'POST', path: '/item/prices', service: 'recordPrice' },
  { method: 'POST', path: '/item/prices/at', service: 'priceAt' },
  { method: 'POST', path: '/item/prices/list', service: 'listPrices' },
  { method: 'POST', path: '/item/valuation', service: 'valuation' },
] as const satisfies readonly EndpointDefinition[];
