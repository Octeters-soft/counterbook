---
'counterbook': minor
---

Procurement and budget for host apps.

- **Row version.** Requisitions, RFQs, quotations, orders and receipts have a `rowVersion` that rises on every change. Migration `0001_row_version` adds the column and GIN indexes on the line dimensions. Run it before you upgrade the code.
- **Draft edits.** New `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder` and `updateReceipt`. They take the version you read and fail with `PROCUREMENT_VERSION_CONFLICT` when it is stale.
- **Lists.** New `listRfqs`, `listQuotations`, `listComparisons`, `listReceipts` and `listSupplierReturns`, with status and `dimensions` filters. `accounting.listDocuments` also takes `dimensions`.
- **RFQ states.** New `cancelRfq`. An award closes the RFQ, and a closed or cancelled RFQ takes no new comparison. A comparison can choose only lines of submitted quotations. `compareQuotations` returns a `status` for each offer.
- **Fulfilment.** New `requisitionStatus`.
- **Approval subjects.** A requisition, comparison or order sends the dimensions its lines share, and orders (and single-supplier comparisons) send the supplier as the party.
- **Budget.** New `setBudgetPolicy` changes the policy of an approved budget. Weakening a stage needs `budget.approve`.

**Breaking:** `listRequisitions` and `listOrders` now return `{ items, next }` instead of an array, and take `limit` and `before`. Change `await api.listOrders(input, ctx)` to `(await api.listOrders(input, ctx)).items`.
