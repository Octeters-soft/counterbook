# Counter Book

## 0.5.1

### Patch Changes

- 9d652d7: Stock counts held for approval now correct stock properly when it moves while they wait.

  - **Difference fixed at submission.** `submitCount` stores each line's counted − on hand, and approval applies that to whatever is on hand then. `getCount` and `listCounts` show it while the count is held.
  - **Later movements.** Approval no longer fails with `STOCK_BACKDATED` when an item moved on a later date. The adjustment is dated on that later date.
  - **Rejection needs a recount.** A rejected count loses its counted quantities. Call `recordCount` again before `submitCount`.
  - **One pending count.** A count of an item that another held count at the location holds is refused with `INVENTORY_COUNT_PENDING`.
  - **Approval amount.** Found stock with a unit cost is valued at that cost, so some counts that posted on submission are now held.

  **When you upgrade:** reject the counts that are already waiting for approval and count them again. They have no stored difference, so approving one still loses the movements made while it waited.

- `core.events.drain` no longer returns with an event undelivered when an older open transaction on the server commits while it runs. It checked what was held back after its delivery pass, so an event released in between was missed.

## 0.5.0

### Minor Changes

- 9e34780: Budget holds through short close, over-receipt, amendment and bill reversal.

  - **Short close.** `closeOrder` keeps budget for goods received and not yet billed, so their bill posts. A later bill, return or receipt reversal lowers it. Orders closed before this release hold nothing: their bills count as actual under the budget's `actual` policy.
  - **Over-receipt.** A bill for a receipt above the order quantity posts. It takes what the order holds and counts the rest as actual. A second bill on a spent hold does the same.
  - **Budget.** `releaseCommitment` takes `keep`, the amount still to be held.
  - **Reversed bills.** Reversing a purchase bill now takes its amount out of the budget, and the order holds its part again. New `budget.reverseConsumption`. Bills reversed before this release stay counted. Price variance journals and stock revaluation are still not undone.
  - **Returns.** `openReceipts` counts a return of billed goods once, so units still waiting for their bill show as open.
  - **Orders.** `cancelOrder` refuses an order billed before receipt. `requisitionStatus` counts a rejected or amended order that is in draft.
  - **Outputs.** RFQ lines have `requisitionId`, quotations have `leadTimeDays` and `createdAt`, and `listReceipts` takes `partyId`.

  **Breaking:** `amendOrder` returns the order as `draft` and no longer holds budget. Call `submitOrder` next, so the change gets the same checks and approval as a new order. It refuses a blocked supplier and an order billed before receipt, and `updateOrder` cannot change the supplier of an amended order.

### Patch Changes

- f8e493f: Several supplier returns of one receipt line no longer credit the same billed units twice.

  - Debit notes for a receipt line never add up to more than its posted bills, and each unit goes back at the price of its bill.
  - A return of goods not yet billed clears their accrual in goods received not invoiced, for stock and non-stock lines. A difference from the stock cost goes to price variance.

  Returns posted before this release are not corrected. A debit note that went over its bill has to be settled by hand.

## 0.4.0

### Minor Changes

- db41541: Procurement and budget for host apps.

  - **Row version.** Requisitions, RFQs, quotations, orders and receipts have a `rowVersion` that rises on every change. Migration `0001_row_version` adds the column and GIN indexes on the line dimensions. Run it before you upgrade the code.
  - **Draft edits.** New `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder` and `updateReceipt`. They take the version you read and fail with `PROCUREMENT_VERSION_CONFLICT` when it is stale.
  - **Lists.** New `listRfqs`, `listQuotations`, `listComparisons`, `listReceipts` and `listSupplierReturns`, with status and `dimensions` filters. `accounting.listDocuments` also takes `dimensions`.
  - **RFQ states.** New `cancelRfq`. An award closes the RFQ, and a closed or cancelled RFQ takes no new comparison. A comparison can choose only lines of submitted quotations. `compareQuotations` returns a `status` for each offer.
  - **Fulfilment.** New `requisitionStatus`.
  - **Approval subjects.** A requisition, comparison or order sends the dimensions its lines share, and orders (and single-supplier comparisons) send the supplier as the party.
  - **Budget.** New `setBudgetPolicy` changes the policy of an approved budget. Weakening a stage needs `budget.approve`.

  **Breaking:** `listRequisitions` and `listOrders` now return `{ items, next }` instead of an array, and take `limit` and `before`. Change `await api.listOrders(input, ctx)` to `(await api.listOrders(input, ctx)).items`.

## 0.3.1

### Patch Changes

- 9943a68: Works with drizzle-orm 1.0 as well as 0.45.

  - Ledger balances name every computed column in each part of their union. drizzle-orm 1.0 refused the unnamed ones, so balances, the general ledger, trial balance, profit and loss, balance sheet, and every posting that checks a balance (stock, budgets, procurement, payments) failed with an "alias" error.
  - The `drizzle-orm` peer range is now `^0.45.4 || ^1.0.0-rc.6`.

  The type declarations are still built against drizzle-orm 0.45. A host on drizzle-orm 1.0 type-checks with `skipLibCheck: true`.

## 0.3.0

### Minor Changes

- Security and API fixes from the 0.2.0 review (OpenSpec change `harden-access-and-api-surface`).

  **Security**

  - `rotateApiKey` refuses with `PLATFORM_GRANT_ESCALATION` unless the caller holds what the client's grants give, each at its grant's scope. Before, anyone with `platform.client.manage` could take over a stronger client's access.
  - Platform administration needs an organization-wide grant. Member, role, scope, API-client, PII and approval-rule services are `organizationWide`. `grant` and `revoke` need `platform.grant.manage` where the grant is, and `listGrants` shows a branch admin only those grants. Before, a permission held at one branch acted on the whole organization.
  - Services can declare `organizationWide: true`. Core passes it to the Authorizer as `request.organizationWide`.

  **Errors and inputs**

  - Integer amounts are limited to ±(2^63 − 1) and decimal inputs to their column, so oversized values are a 400 `VALIDATION_FAILED`. A database out-of-range error is a 422 `VALUE_OUT_OF_RANGE`, not a 500.
  - Logged and stored errors no longer include SQL parameters or Postgres `detail`.
  - Error bodies are `{ code, message, i18nKey, params }`. `message` is now English text, and the translation key moved to `i18nKey`. The client's `ApiError` has `i18nKey` too.
  - A path called with the wrong method answers 405 `METHOD_NOT_ALLOWED` with an `Allow` header.

  **Names and packaging**

  - New API keys start with `cbk_`. `oc_` keys keep working until 1.0.
  - `aesGcmCipher` writes format `v2.`. It still reads `v1.`, and `rekeyPii` rewrites it.
  - `drizzle-orm` is a peer dependency, so the host's copy is the only one. `pg` is no longer a dependency.

  **Upgrading from 0.2**

  1. Give administrators of members, roles, scopes, API clients, PII or approval rules their role organization-wide. Scoped grants no longer reach those services.
  2. Where you showed `message` as a translation key, use `i18nKey`.
  3. Rotate `oc_` keys when convenient. They still work.
  4. 0.3 writes every new PII value as `v2.`, which 0.2 cannot read: replace all instances at once, and roll back to 0.2 only with a database backup. Then run `platform.rekeyPii` until `piiKeyStatus().staleFormat` is 0 in every organization.
  5. Make sure your app depends on `drizzle-orm` itself (`pnpm add drizzle-orm pg`).

## 0.2.0

### Minor Changes

- fb09b2c: Postgres schemas now use the `cb_` prefix (`cb_core`, `cb_ledger`, and the rest) instead of `oc_`. Apply this on a new database. API keys still start with `oc_`.

## 0.1.0

First public release: core, platform (access control, scopes, API clients, approvals, PII
encryption), ledger, party, item, accounting, inventory, budget, procurement, the typed client,
test utilities and the `counterbook` CLI, in one package.
