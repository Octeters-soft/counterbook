// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const procurementEndpoints = [
  { method: 'POST', path: '/procurement/settings', service: 'configure' },
  { method: 'POST', path: '/procurement/settings/get', service: 'getSettings' },
  { method: 'POST', path: '/procurement/requisitions', service: 'createRequisition' },
  { method: 'POST', path: '/procurement/requisitions/get', service: 'getRequisition' },
  { method: 'POST', path: '/procurement/requisitions/list', service: 'listRequisitions' },
  { method: 'POST', path: '/procurement/requisitions/submit', service: 'submitRequisition' },
  { method: 'POST', path: '/procurement/requisitions/resume', service: 'resumeRequisition' },
  { method: 'POST', path: '/procurement/requisitions/cancel', service: 'cancelRequisition' },
  { method: 'POST', path: '/procurement/requisitions/close', service: 'closeRequisition' },
  { method: 'POST', path: '/procurement/rfqs', service: 'createRfq' },
  { method: 'POST', path: '/procurement/rfqs/send', service: 'sendRfq' },
  { method: 'POST', path: '/procurement/rfqs/get', service: 'getRfq' },
  { method: 'POST', path: '/procurement/rfqs/compare', service: 'compareQuotations' },
  { method: 'POST', path: '/procurement/quotations', service: 'recordQuotation' },
  { method: 'POST', path: '/procurement/quotations/submit', service: 'submitQuotation' },
  { method: 'POST', path: '/procurement/quotations/get', service: 'getQuotation' },
  { method: 'POST', path: '/procurement/comparisons', service: 'createComparison' },
  { method: 'POST', path: '/procurement/comparisons/submit', service: 'submitComparison' },
  { method: 'POST', path: '/procurement/comparisons/resume', service: 'resumeComparison' },
  { method: 'POST', path: '/procurement/comparisons/get', service: 'getComparison' },
  { method: 'POST', path: '/procurement/orders', service: 'createOrder' },
  { method: 'POST', path: '/procurement/orders/get', service: 'getOrder' },
  { method: 'POST', path: '/procurement/orders/list', service: 'listOrders' },
  { method: 'POST', path: '/procurement/orders/submit', service: 'submitOrder' },
  { method: 'POST', path: '/procurement/orders/resume', service: 'resumeOrder' },
  { method: 'POST', path: '/procurement/orders/amend', service: 'amendOrder' },
  { method: 'POST', path: '/procurement/orders/close', service: 'closeOrder' },
  { method: 'POST', path: '/procurement/orders/cancel', service: 'cancelOrder' },
  { method: 'POST', path: '/procurement/orders/status', service: 'orderStatus' },
  { method: 'POST', path: '/procurement/receipts', service: 'createReceipt' },
  { method: 'POST', path: '/procurement/receipts/get', service: 'getReceipt' },
  { method: 'POST', path: '/procurement/receipts/post', service: 'postReceipt' },
  { method: 'POST', path: '/procurement/receipts/reverse', service: 'reverseReceipt' },
  { method: 'POST', path: '/procurement/receipts/open', service: 'openReceipts' },
  { method: 'POST', path: '/procurement/bills', service: 'createBill' },
  { method: 'POST', path: '/procurement/returns', service: 'createSupplierReturn' },
  { method: 'POST', path: '/procurement/returns/post', service: 'postSupplierReturn' },
  { method: 'POST', path: '/procurement/direct', service: 'directPurchase' },
] as const satisfies readonly EndpointDefinition[];
