## Why

A host app that runs procurement for several projects needs four things that 0.3.1 does not give:

- route a document's approval by its project;
- list procurement documents for one project, page by page;
- correct a draft before it is sent;
- see how far a requisition has been sourced and ordered.

The first host is construction-erp-v2. Its `add-procurement` change tags every procurement line with `dimensions: { project, site?, boqItem? }`. It keeps one budget per project with `dimensionKeys: ['project']`. `project` and `site` are platform scope ids. The host never calls counterbook procurement from a client. Each user action goes through a host service in one transaction.

Today:

- **Approvals.** `subjectOf` (`packages/procurement/src/support.ts:249`) always passes `dimensions: {}`. Approval rules can apply only company-wide.
- **Lists.** `listRequisitions` and `listOrders` take only `status` and `limit`. RFQs, quotations, comparisons, receipts and supplier returns have no list.
- **Draft edits.** There are none, except `amendOrder` on open orders.
- **RFQs.** They never leave `sent`. Nothing sets the `closed` and `cancelled` RFQ statuses or the `expired` quotation status that `schema.ts` declares.
- **Budget policy.** After a budget is approved, its control policy cannot change. A host that starts on `warn` cannot move to `stop`.

## What Changes

- **Approval subjects.** `submitRequisition`, `submitComparison` and `submitOrder` build the subject with `dimensions` set to the entries that every line has with the same value. A comparison uses its RFQ lines. Comparisons and orders also set `partyId`: an order uses its supplier, and a comparison sets it only when every awarded line goes to one supplier.
- **Lists.** New: `listRfqs`, `listQuotations`, `listComparisons`, `listReceipts`, `listSupplierReturns`. Every procurement list, `listRequisitions` and `listOrders` included, takes `dimensions`, `limit` and a `before` cursor. It returns `{ items, next }`, newest first, each item with its header and its lines. `accounting.listDocuments` gains the same `dimensions` filter.
- **Draft edits.** `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder` and `updateReceipt` replace the header and lines of a draft. They use a `rowVersion`.
- **Row version.** The five draft-editable headers get a `row_version` column. Every state change adds 1. Every get, create and list output returns `rowVersion`.
- **RFQ and quotation states.** `cancelRfq` cancels an RFQ. An RFQ closes when its comparison is approved. A submitted quotation past `validUntil` reads as `expired`.
- **RFQ guards.** A comparison can be made, submitted and awarded only while its RFQ is `sent`. A comparison can choose only submitted quotation lines.
- **Requisition fulfilment.** `requisitionStatus` returns, per line, the quantity requested, on RFQs and ordered.
- **Budget policy.** `setBudgetPolicy` changes the policy of an approved budget.
- **BREAKING:** `listRequisitions` and `listOrders` return `{ items, next }`, not an array.

## Non-goals

- No change to how budget lines match spending, to the posting rules, or to numbering.
- No vendor-approval states on parties. The host keeps "pending" itself. Blocking stays as it is.
- No custom fields on lines, and no copy of custom fields from comparison to order. The host uses dimensions.
- No line quantity or price in `procurement.lineChecks` (`LineView`).
- No override of a budget `stop` from procurement.
- No `updateComparison`. A rejected comparison becomes `cancelled`, and the user makes a new one.
- No filter by `holdReason`, `neededBy`, priority or delivery date. The host filters those itself.
- No change to `thresholds` of an approved budget.
- No rule that all lines of a document share one value for a dimension. The host enforces that.

## Capabilities

### New Capabilities

- `procurement`: approval subjects with shared dimensions and supplier, lists with dimension filter and cursor paging, draft edits with a row version, RFQ and quotation states, and requisition fulfilment.
- `budget`: changing the control policy of an approved budget.

### Modified Capabilities

(none. No spec exists yet for procurement, budget or accounting lists.)

## Impact

- **`packages/procurement`:** services, `endpoints.ts`, `client.ts`, README, tests. A migration `0001` adds `row_version` to five headers and GIN indexes on `dimensions` of four line tables. No new table.
- **`packages/accounting`:** `listDocuments` input, endpoint and docs.
- **`packages/budget`:** `setBudgetPolicy` service, endpoint, client and README.
- **`packages/counterbook`:** a changeset for 0.4.0 with the breaking list output. The bundle must carry the new migration.
- **Docs:** the procurement, accounting and budget READMEs and a one-line addendum to ADR 0030 that points to the new specs.
