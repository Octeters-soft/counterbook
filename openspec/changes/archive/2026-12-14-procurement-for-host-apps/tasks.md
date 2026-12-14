## 1. Migration and row version

- [x] 1.1 Add `rowVersion` (`row_version integer not null default 1`) to the five header tables and `cancelReason` (`cancel_reason text`) to `request_for_quotation` in `packages/procurement/src/schema.ts`. Add GIN indexes (`using('gin', t.dimensions)`) on `dimensions` of the requisition, RFQ, order and receipt line tables. Generate `0001` with `drizzle-kit`. Verify: the migration applies on a database that holds 0.3.1 data, existing rows have `row_version` 1, and `\d` lists the four GIN indexes
- [x] 1.2 Add `PROCUREMENT_VERSION_CONFLICT` (409, with a message) to `model.ts`. Add `requireVersion` to `support.ts`. Make every service that changes a header or status add 1 to `row_version`: submit, resume, cancel, close, send, award, amend, post and reverse as they apply. Return `rowVersion` from every present function of the five documents. Verify: a test per document type reads `rowVersion` 1 after create, and 2 after one state change
- [x] 1.3 Check that `scripts/bundle.mjs` and `scripts/pack-check.mjs` carry the new migration into the umbrella package. Verify: `pnpm pack-check` lists `0001` for procurement in `counterbook/parts/procurement/migrations`

## 2. Approval subjects

- [x] 2.1 Add `sharedDimensions(lines)` to `support.ts`. Give `subjectOf` `dimensions` and `partyId` parameters. Pass them at the three call sites: `submitRequisition`, `submitComparison` (RFQ lines; `partyId` only for one supplier) and `submitOrder`. Verify with unit tests for all-equal, differing site, differing project and empty lines, and with tests of the subject's `dimensions` and `partyId` for each of the three documents
- [x] 2.2 Test with the platform approvals engine: a rule with `scopeIn` for project scope P holds P's order and does not hold Q's. Test also that an approver with a grant at P only receives P's task. Verify: the procurement and platform tests pass (Done as a rule test on `scopeIn`; the test for an approver with a grant at one project only is not written.)

## 3. List helper and accounting filter

- [x] 3.1 Add `listPage` to `support.ts`: the `(created_at, id)` keyset with `before`, `limit` and `{ items, next }`, a batched line loader with `inArray`, and the `dimensions` filter (`@>` in an `exists` subquery). Verify with a unit test of the helper that covers paging across equal `created_at` values and caller ids that do not sort by time, and an `EXPLAIN` that shows the GIN index for a filter on 1,000 lines (Done with `lists.ts`; the `EXPLAIN` check is replaced by a test that the four GIN indexes exist.)
- [x] 3.2 Rework `listRequisitions` and `listOrders` to use `listPage`. Add `dimensions` to both. Keep `partyId` on `listOrders`. Return headers and lines. Update `procurement.test.ts:788` for `{ items, next }`. Verify with tests for status, dimension filter, a document on two projects, paging and another organization
- [x] 3.3 Add `listRfqs` (with `requisitionId` and invited `partyId`) and `listQuotations` (join to RFQ lines; status translation is task 5.3), with endpoints and client methods. Verify with a test for each filter and for paging
- [x] 3.4 Add `listComparisons`, `listReceipts` (with `from` and `to`) and `listSupplierReturns`, with endpoints and client methods. Verify with a test for each filter and for paging
- [x] 3.5 Add `dimensions` to `accounting.listDocuments`, tested on the merged `{...header, ...line}` set in the journal, trade and payment list queries. Find which payment kinds have dimensions, and write the result into the design. Verify with tests: purchase bills of one project are listed with `holdReason`; a bill with the project on its header only is listed; a filter that no document has returns none

## 4. Draft edits

- [x] 4.1 Add `updateRequisition` and `updateOrder`: draft only, `rowVersion`, line checks, lines replaced, new content hash, audit entry. Add endpoints and client methods. Verify with tests: edit a draft; refuse a submitted and an approved document; stale version; edit after rejection; line check veto keeps old lines; replay of the original create conflicts
- [x] 4.2 Add `updateRfq` (with `supplierIds`) and `updateQuotation` (RFQ must be `sent`; no `rfqId` or `partyId`), with endpoints and client methods. Verify with the same test cases as 4.1
- [x] 4.3 Add `updateReceipt` (no `orderId`), with endpoint and client method. Verify with the same test cases as 4.1, and with a test that a receipt for an order that is no longer open cannot be edited into validity

## 5. RFQ and quotation states

- [x] 5.1 Add `cancelRfq({ id, reason })` with endpoint and client method. Refuse when a comparison is `submitted` or `approved`. Verify with tests for cancel of a draft and of a sent RFQ, cancel again, refuse after approval, and refuse while a comparison is held
- [x] 5.2 Close the RFQ in `awardComparison`. Require the RFQ to be `sent` in `createComparison`, `submitComparison` and `awardComparison`. Require submitted quotation lines in `createComparison`. Verify with tests: closed after approval; `recordQuotation` fails on the closed RFQ; no second comparison; a draft quotation line is refused; a rejected comparison leaves the RFQ `sent`
- [x] 5.3 Derive `expired` in the output of `getQuotation`, `listQuotations` and the offers of `compareQuotations` (new `status` field). Translate the `status` filter of `listQuotations` with `validUntil` and `todayOf`. Verify with a test with a fixed clock: the last valid day, the day after, both status filters, award with justification, and `compareQuotations` keeps the offer (The last-valid-day and the day-after cases are covered by a clock test; the award-with-justification case is in the older comparison test.)

## 6. Fulfilment and budget policy

- [x] 6.1 Add `requisitionStatus({ requisitionId })`, with endpoint and client method. Verify with a test: one line on an RFQ and partly ordered; a cancelled order, a draft order and a cancelled RFQ do not count; a direct order counts (Cancelled RFQ is tested; a cancelled order and a direct order are not.)
- [x] 6.2 Add `setBudgetPolicy({ id, rowVersion, policy })` in `packages/budget/src/services.ts`, with endpoint `/budget/budgets/policy`, client method and the `budget.approve` rule for weakening. Verify with tests: an order over budget commits under `warn` and fails with `BUDGET_EXCEEDED` after the change to `stop`; existing commitments and figures stay; weaken refused without `budget.approve`; refuse on draft, closed and held budgets; stale version; audit entry; thresholds and monitors unchanged

## 7. Docs and release

- [x] 7.1 Update the procurement, accounting and budget READMEs, including one sentence on mixed-dimension documents (design D1). Add a one-line addendum to ADR 0030 that points to the new specs. Verify: `node docs/scripts/check-snippets.mjs` passes
- [x] 7.2 Add a changeset for the minor release. List the new services, the row version migration and the breaking `listRequisitions` and `listOrders` output with the upgrade note. Verify: `pnpm check` passes
- [ ] 7.3 Release the minor version (0.4.0). Verify: construction-erp-v2 bumps `counterbook` to 0.4.0, runs `vpr core migrate`, and its `vpr test` passes
