# procurement Specification

## Purpose

TBD - created by archiving change procurement-for-host-apps. Update Purpose after archive.

## Requirements

### Requirement: Approval subjects carry shared dimensions and the supplier

When a requisition, comparison or order is submitted, the submission subject SHALL have `dimensions` set to the entries that every line has with the same value. A key that one line lacks, or that two lines give different values, MUST NOT be in the subject. A comparison MUST use the lines of its RFQ. The subject of an order MUST have the order's supplier as `partyId`. The subject of a comparison MUST have `partyId` only when every awarded line belongs to quotations of one supplier.

#### Scenario: All lines share a project

- **WHEN** a requisition with three lines that all have `project: P` is submitted
- **THEN** the subject's `dimensions` is `{ project: P }`

#### Scenario: Lines differ on a key

- **WHEN** a requisition has lines with `project: P` and `site: S1`, and `project: P` and `site: S2`
- **THEN** the subject's `dimensions` is `{ project: P }`

#### Scenario: Lines differ on every key

- **WHEN** a requisition has one line with `project: P` and one with `project: Q`
- **THEN** the subject's `dimensions` is `{}`
- **AND** a rule scoped to project P does not apply to it

#### Scenario: A rule scoped to a project holds only that project's order

- **WHEN** an approval rule applies to scope P
- **AND** one order has all lines on P and another has all lines on Q
- **THEN** the order for P is held for approval
- **AND** the order for Q is not held by that rule

#### Scenario: Order and comparison supplier

- **WHEN** an order is submitted, or a comparison whose chosen quotations all belong to supplier S is submitted
- **THEN** the subject's `partyId` is S

#### Scenario: Comparison with two suppliers

- **WHEN** a comparison awards lines to two suppliers and is submitted
- **THEN** the subject has no `partyId`

### Requirement: Procurement lists

Counterbook SHALL list RFQs, quotations, comparisons, receipts and supplier returns. `listRequisitions` and `listOrders` SHALL use the same shape. Each list MUST accept `limit` (1 to 200, default 50) and `before`, and MUST return `{ items, next }`, newest first by creation time and then id. Each item MUST have the header fields of the document's `get` output, its lines, and the `dimensions` of each line. The filters are:

- `listRequisitions`: `status`, `dimensions`
- `listRfqs`: `status`, `requisitionId`, `partyId` (an invited supplier), `dimensions`
- `listQuotations`: `rfqId`, `partyId`, `status`, `dimensions`
- `listComparisons`: `rfqId`, `status`, `dimensions`
- `listOrders`: `status`, `partyId`, `dimensions`
- `listReceipts`: `orderId`, `partyId`, `locationId`, `status`, `from`, `to` (posting date), `dimensions`
- `listSupplierReturns`: `receiptId`, `status`, `dimensions`

A `dimensions` filter MUST match a document when at least one line has every given entry. For a quotation, a comparison or a supplier return, the line dimensions MUST be those of the RFQ line or the receipt line that the line refers to. Every list MUST return only the caller's organization.

#### Scenario: Filter by project

- **WHEN** a requisition has lines on project P and another has lines on project Q
- **AND** `listRequisitions({ dimensions: { project: P } })` is called
- **THEN** only the first requisition is returned
- **AND** each of its lines has its `dimensions`

#### Scenario: A document with lines on two projects

- **WHEN** an order has one line on project P and one on project Q
- **THEN** `listOrders` filtered by P and `listOrders` filtered by Q both return it

#### Scenario: Filter through a join

- **WHEN** a quotation answers an RFQ whose lines are on project P
- **THEN** `listQuotations({ dimensions: { project: P } })` returns it

#### Scenario: Paging

- **WHEN** 5 orders exist and `listOrders({ limit: 2 })` is called
- **THEN** it returns the 2 newest and a `next`
- **AND** `listOrders({ limit: 2, before: next })` returns the next 2, and then the last one with `next` null

#### Scenario: Caller-supplied ids

- **WHEN** documents are created with caller ids that do not sort by time
- **THEN** a list still returns them newest first by creation time

#### Scenario: Invited supplier

- **WHEN** `listRfqs({ partyId: S })` is called
- **THEN** it returns the RFQs that invited S, and no others

#### Scenario: Other organization

- **WHEN** a caller from another organization lists
- **THEN** no item of the first organization is returned

#### Scenario: Breaking output

- **WHEN** `listRequisitions` or `listOrders` is called
- **THEN** the result is an object with `items` and `next`, not an array

### Requirement: Accounting documents list by dimension

`accounting.listDocuments` SHALL accept `dimensions`. It MUST match a document when at least one line, merged over the document's header dimensions, has every given entry.

#### Scenario: Purchase bills of one project

- **WHEN** two purchase bills have lines on project P and one has lines on project Q
- **AND** `listDocuments({ documentTypes: ['accounting.purchaseBill'], dimensions: { project: P } })` is called
- **THEN** the two bills of P are returned with their `holdReason` and line dimensions

#### Scenario: Header dimension

- **WHEN** a bill has `dimensions: { project: P }` on its header and its lines have none
- **THEN** a filter for P returns it

### Requirement: Draft documents can be edited

Counterbook SHALL provide `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder` and `updateReceipt`. Each MUST take `{ id, rowVersion }` and the fields of the matching create service, except the fields that tie the document to its parent: `rfqId` and `partyId` of a quotation, and `orderId` of a receipt. Each MUST replace the header and lines of a document in `draft` and MUST run the checks that the create service runs. A document in any other status MUST fail with `PROCUREMENT_INVALID_TRANSITION`. A stale `rowVersion` MUST fail with `PROCUREMENT_VERSION_CONFLICT`. Every state change of a requisition, RFQ, quotation, order or receipt MUST add 1 to its `rowVersion`. Every output of these documents MUST return `rowVersion`. Each update MUST write an audit entry and MUST recalculate the content hash.

#### Scenario: Edit a draft

- **WHEN** a draft requisition with `rowVersion` 1 is updated with new lines
- **THEN** the new lines replace the old lines
- **AND** the result has `rowVersion` 2

#### Scenario: Refuse a document that is not a draft

- **WHEN** an approved requisition is updated
- **THEN** the call fails with `PROCUREMENT_INVALID_TRANSITION`
- **AND** the requisition does not change

#### Scenario: Stale version

- **WHEN** two callers read a draft order at `rowVersion` 1 and the first one updates it
- **AND** the second one updates it with `rowVersion` 1
- **THEN** the second call fails with `PROCUREMENT_VERSION_CONFLICT`

#### Scenario: A state change makes a version stale

- **WHEN** a caller reads a draft requisition at `rowVersion` 1, and another caller submits it
- **THEN** the first caller's update fails, because the document is no longer a draft

#### Scenario: A rejected document can be edited

- **WHEN** an approver rejects a submitted order and it returns to `draft`
- **THEN** `updateOrder` with the current `rowVersion` succeeds

#### Scenario: Line checks run

- **WHEN** a line check vetoes a line in an `updateRequisition` call
- **THEN** the call fails and the requisition keeps its old lines

#### Scenario: Replay of the original create

- **WHEN** a draft made with `createRequisition({ id })` is updated
- **AND** `createRequisition` is called again with the same id and the original content
- **THEN** the call fails with a conflict

#### Scenario: A quotation cannot change its parent

- **WHEN** `updateQuotation` is called
- **THEN** its input has no `rfqId` or `partyId`, and the quotation keeps both

### Requirement: RFQs can be cancelled and close on award

`cancelRfq({ id, reason })` SHALL cancel an RFQ in `draft` or `sent`, with permission `procurement.buy`. It MUST refuse with `PROCUREMENT_INVALID_TRANSITION` when a comparison of the RFQ is `submitted` or `approved`. When a comparison is approved, its RFQ MUST move to `closed` in the same transaction as the orders. `createComparison`, `submitComparison` and the award step MUST require the RFQ to be `sent`. `createComparison` MUST require every chosen quotation line to belong to a `submitted` quotation.

#### Scenario: Cancel a sent RFQ

- **WHEN** a sent RFQ with no comparison is cancelled with a reason
- **THEN** its status is `cancelled`
- **AND** its lines no longer count in `requisitionStatus`

#### Scenario: Refuse after approval

- **WHEN** an RFQ has an approved comparison and `cancelRfq` is called
- **THEN** the call fails with `PROCUREMENT_INVALID_TRANSITION`

#### Scenario: Refuse while a comparison waits for approval

- **WHEN** an RFQ has a comparison that is `submitted` and held
- **AND** `cancelRfq` is called
- **THEN** the call fails with `PROCUREMENT_INVALID_TRANSITION`

#### Scenario: Close on award

- **WHEN** a comparison is approved
- **THEN** its RFQ is `closed`
- **AND** `recordQuotation` on that RFQ fails

#### Scenario: No second comparison on a closed RFQ

- **WHEN** an RFQ is `closed` and `createComparison` is called for it
- **THEN** the call fails with `PROCUREMENT_INVALID`

#### Scenario: Quotation must be submitted

- **WHEN** `createComparison` chooses a line of a draft quotation
- **THEN** the call fails with `PROCUREMENT_INVALID`

#### Scenario: A rejected comparison

- **WHEN** an approver rejects a comparison
- **THEN** its status is `cancelled` and its reason is in `holdReason`
- **AND** the RFQ stays `sent`, so a new comparison can be made

### Requirement: Quotations expire on read

A `submitted` quotation with `validUntil` before today SHALL read as `expired` in `getQuotation`, `listQuotations` and the offers of `compareQuotations`. The stored status MUST stay `submitted`. `listQuotations({ status: 'submitted' })` MUST NOT return an expired quotation, and `listQuotations({ status: 'expired' })` MUST return it. Awarding an expired quotation MUST still need a justification, as before.

#### Scenario: Expired on read

- **WHEN** a quotation was submitted with `validUntil` 2026-01-31 and today is 2026-02-01
- **THEN** `getQuotation` returns status `expired`

#### Scenario: Not expired on the last day

- **WHEN** today is 2026-01-31
- **THEN** `getQuotation` returns status `submitted`

#### Scenario: List by status

- **WHEN** one quotation is expired and one is valid
- **THEN** `listQuotations({ status: 'expired' })` returns the first only
- **AND** `listQuotations({ status: 'submitted' })` returns the second only

#### Scenario: Award with justification

- **WHEN** a comparison chooses an expired quotation with a justification
- **THEN** the award succeeds

#### Scenario: Compare keeps expired offers

- **WHEN** `compareQuotations` is called for an RFQ with an expired quotation
- **THEN** the offer is in the result with `expired: true` and status `expired`

### Requirement: Requisition fulfilment can be read

`requisitionStatus({ requisitionId })` SHALL return, for each requisition line, `requested`, `onRfqs` and `ordered`. `onRfqs` MUST be the sum of RFQ line quantities that refer to the line, on RFQs that are not `cancelled`. `ordered` MUST be the sum of order line quantities that refer to the line, on orders that are `submitted`, `open` or `closed`, and on `draft` orders that have a number (rejected or under amendment). The service needs `procurement.read` and MUST NOT lock rows.

#### Scenario: Partly sourced and ordered

- **WHEN** a requisition line asks for 100, an RFQ asks for 100, and an open order has 40
- **THEN** the line shows `requested` 100, `onRfqs` 100 and `ordered` 40

#### Scenario: Cancelled and draft documents

- **WHEN** one order of 30 is `cancelled` and one order of 20 is a `draft` that was never submitted
- **THEN** neither is in `ordered`

#### Scenario: Rejected or amended order

- **WHEN** a submitted order of 10 is rejected, or an open order of 10 is amended
- **THEN** its 10 stays in `ordered` while it is a draft

#### Scenario: Cancelled RFQ

- **WHEN** the RFQ is `cancelled`
- **THEN** `onRfqs` is 0

#### Scenario: Direct order

- **WHEN** an order line refers to a requisition line and no RFQ exists
- **THEN** the order quantity is in `ordered`

### Requirement: An amended order is approved again

`amendOrder` SHALL take an `open` order with no received quantity and no bill before receipt that is not cancelled or reversed. It MUST refuse a blocked supplier. It MUST release the budget holds, replace the lines, add 1 to `revision` and set the status to `draft`, and MUST NOT place holds. `submitOrder` MUST then run the checks, the approval and the holds under the new revision. The order MUST keep its number, and `updateOrder` MUST refuse another supplier when `revision` is above 1. `cancelOrder` MUST refuse an open order with a received quantity or such a bill.

#### Scenario: Amend above an approval limit

- **WHEN** an open order is amended and a submission check holds the new content
- **THEN** `submitOrder` leaves it `submitted`
- **AND** nothing is committed until it is approved

#### Scenario: Billed before receipt

- **WHEN** an open order has a posted bill and no receipt, and it is amended
- **THEN** the call fails with `PROCUREMENT_INVALID`
- **AND** the order does not change

### Requirement: A short close keeps what is owed

`closeOrder` SHALL leave committed, for each line, the order price of what arrived and no posted bill has taken, and never more than the line still holds. A return of billed goods comes off the billed quantity first, so it MUST NOT lower the unbilled quantity until the returned quantity passes the billed one. Reversing a receipt, posting a return or posting a bill on a closed order MUST lower the hold to match. `openReceipts` MUST use the same quantity rule.

#### Scenario: Bill after a short close

- **WHEN** an order of 10 has 6 received and is closed
- **THEN** the value of 6 stays committed
- **AND** the bill for 6 posts and consumes it

#### Scenario: Billed goods go back

- **WHEN** 6 are received, 4 are billed, and 2 are returned
- **THEN** 2 are still open to bill

### Requirement: A reversed bill gives its budget back

Reversing a purchase bill that matches an order or a receipt SHALL take back what the bill consumed, on the reversal date. An open order MUST hold again what the bill took from its hold. A closed order MUST hold only what is received and unbilled.

#### Scenario: Bill, reverse, bill again

- **WHEN** a bill for an open order is posted, reversed and made again
- **THEN** the budget counts it once
