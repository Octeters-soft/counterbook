## Context

**Source of the request.** construction-erp-v2, change `add-procurement` (design D13). The host reads every decision below from its own code and specs. Facts from the host that shape this design:

- Every host document belongs to one project. The host checks this in its own services, and no client reaches counterbook directly (only `/api/auth` is routed).
- `project` and `site` dimension values are platform scope ids. `boqItem` is a BOQ item key. A `site` can differ between lines of one document. A `boqItem` differs on almost every line.
- New and existing budgets use thresholds `[80, 100]`. The host changes only the policy (`order: stop`).
- The host lists 50 rows a page, newest first, filtered by project and status. It makes ids with `uuidv7`.
- The host lets a user edit a draft, and an approver can return a document to its author.

**How approval subjects work today.** The platform engine reads `subject.dimensions`, `subject.partyId` and `subject.amount` when a document is submitted. `scopeIn` matches subject dimension values that are scope ids of the organization. `dimensionIn` matches one key. `partyIn` matches the party. The engine stores the subject in the approval request. The `resume*` services do not build a subject again.

**Where procurement stores dimensions.** Four line tables have a `dimensions` column: requisition, RFQ, order and receipt lines. Quotation lines, comparison lines and supplier return lines have none. They reach dimensions through a join:

- quotation line → RFQ line;
- comparison line → RFQ line;
- return line → receipt line.

**Optimistic locking today.** Budget and platform have `row_version`. Procurement has none. `contentHash` only makes `createX({ id })` idempotent.

## Goals / Non-Goals

**Goals:**

- The six items in the proposal, in one release.
- No change to a document's flow when a host uses none of the new services, except the breaking list output.
- Each rule is enforced in counterbook, so two hosts get the same behaviour.

**Non-Goals:**

- As in the proposal. In particular, no rule that forces one value per dimension across the lines of a document, and no `updateComparison`.

## Decisions

### D1. Shared dimensions for the subject

`sharedDimensions(lines)` in `support.ts` returns the entries that every line has with the same value. The result is `{}` for no lines. A key that one line lacks, or a key with two values, is left out.

`subjectOf` takes `dimensions` and `partyId` as new parameters. Call sites:

- `submitRequisition`: the requisition lines.
- `submitComparison`: the lines of the comparison's RFQ. `partyId` is set only when every chosen quotation line belongs to quotations of one supplier.
- `submitOrder`: the order lines. `partyId` is the order's supplier.

The `resume*` services do not change. The engine already holds the stored subject.

**Mixed documents.** A document whose lines differ on a key gets no entry for that key, so a rule scoped to one value does not apply to it. We accept this. The host must keep one value per document. A cross-line rule in counterbook would need a new setting, and no host needs it yet. The README says this in one sentence.

**Alternative.** A new procurement setting `singleValueDimensions`. It was rejected for now because it adds a setting, an error and a migration for a check the host already makes.

### D2. Row version

A migration `0001_row_version.sql` adds `row_version integer not null default 1` to `purchase_requisition`, `request_for_quotation`, `supplier_quotation`, `purchase_order` and `goods_receipt`. Existing rows get 1.

- Every service that changes the header or the status adds 1. This includes submit, resume, cancel, close, send, award, amend and post.
- Every present function returns `rowVersion`. That covers get, create, update and list outputs for the five documents.
- The update services refuse a stale value with `PROCUREMENT_VERSION_CONFLICT` (409), like `BUDGET_VERSION_CONFLICT`.
- An update recalculates `contentHash` from its input. A replay of the original `createX({ id })` then fails with the existing "id exists with other content" conflict, not with silent success. `budget.updateDraft` does not do this. We do it because a draft that has been edited is no longer the document that the create call described.

**Alternative.** Use `updatedAt` or `contentHash` as the token. Rejected. `updatedAt` is not exact enough, and `contentHash` does not change on a status change.

### D3. Lists

One helper, `listPage`, in `support.ts` takes the table, the extra filters and the line loader.

**Order and cursor.** Newest first by `(created_at desc, id desc)`. `before` is the id of the last item of the previous page. The helper reads that row's `created_at` and selects rows below `(created_at, id)`. `next` is the id of the last returned item, or `null`. `limit` is 1 to 200, default 50.

`accounting.listDocuments` keeps its current id-only cursor. This change only adds a filter to it.

**Why a keyset in procurement.** A caller can supply the document `id`. An id that is not a uuidv7 does not sort by time, so `order by id` is not "newest first". Some accounting create services also accept a caller id, so the same limit exists there. It is listed in Open Questions.

**Output.** Each item has the header fields of its `get` output and its lines, each line with `dimensions`. The helper loads lines for the whole page in one query with `inArray`. It does not run one query for each document.

**Dimension filter.** `dimensions: Record<string, string>` matches a document when at least one line has all given entries. The SQL is `line.dimensions @> $1::jsonb` in an `exists` subquery. Quotations, comparisons and returns use the join from Context. A document that has no lines never matches a non-empty filter. An empty filter matches all.

**Indexes.** The migration adds GIN indexes (`jsonb_ops`) on `dimensions` of requisition, RFQ, order and receipt lines. Quotation, comparison and return filters use the RFQ or receipt line index through the join.

**Filters per list:**

| List                  | Filters                                                                      |
| --------------------- | ---------------------------------------------------------------------------- |
| `listRequisitions`    | `status`, `dimensions`                                                       |
| `listRfqs`            | `status`, `requisitionId`, `partyId` (invited), `dimensions`                 |
| `listQuotations`      | `rfqId`, `partyId`, `status`, `dimensions`                                   |
| `listComparisons`     | `rfqId`, `status`, `dimensions`                                              |
| `listOrders`          | `status`, `partyId`, `dimensions`                                            |
| `listReceipts`        | `orderId`, `locationId`, `status`, `from`, `to` (posting date), `dimensions` |
| `listSupplierReturns` | `receiptId`, `status`, `dimensions`                                          |

`requisitionId` on `listRfqs` matches an RFQ with a line whose `purchase_requisition_line_id` is a line of that requisition.

**Accounting.** `listDocuments` gains `dimensions`. A trade or journal document matches when its effective line dimensions `{...header, ...line}` contain all given entries. A document with a header dimension and lines with none still matches. Journals and trades match on the merged set. A payment carries dimensions on its header only, so it matches on the header (task 3.5 checked this: every payment kind uses the shared document header, which has `dimensions`). The filter applies inside each family's list query, before the `limit + 1` read.

**Host-only filters.** Priority, `neededBy`, delivery date and `holdReason` are not list filters. A held bill has status `submitted` and a `holdReason` in its output. The host lists with `status: 'submitted'` and filters the page.

### D4. Draft edits

Five services: `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder`, `updateReceipt`. Each takes `{ id, rowVersion, ...fields }`.

- **Fields.** The same fields as the create service, except the fields that tie the document to its parent. Those cannot change: `rfqId` and `partyId` on a quotation, `orderId` on a receipt. `updateRfq` replaces `supplierIds` too.
- **Status.** The document must be `draft`. Any other status fails with `PROCUREMENT_INVALID_TRANSITION`. A requisition or order that an approver rejected is `draft` again and can be edited. Its `holdReason` stays until the next submit.
- **Checks.** The same line checks, supplier checks and validation as create. For a quotation, the RFQ must still be `sent`.
- **Lines.** The header is updated. The old lines are deleted and the new ones are inserted. Line ids change. Order lines keep a caller-given `id`, as in `amendOrder`.
- **Safe to replace.** No other document can point to a draft line:
  - an RFQ needs an approved requisition, so a draft requisition line has no RFQ line;
  - an order line has no receipt before the order opens;
  - a quotation line can be chosen by a comparison, so D6 stops that.
- **Order.** `updateOrder` is for drafts. `amendOrder` stays for open orders.
- **Permissions.** The same as create: `procurement.request` for requisitions, `procurement.buy` for RFQs, quotations and orders, `procurement.receive` for receipts.
- **Audit.** Each update writes `procurement.<document>.updated`.

### D5. RFQ and quotation states

**`cancelRfq({ id, reason })`.** Permission `procurement.buy`. It works on `draft` and `sent`. It refuses with `PROCUREMENT_INVALID_TRANSITION` when a comparison of the RFQ is `submitted` or `approved`. A submitted comparison has an open approval request, and `procurementApprovables` has no cancel service for comparisons, so the request would be left without an owner. The user must reject the pending comparison first. A cancel on a `cancelled` RFQ returns the RFQ. The reason goes into the audit entry and into a new nullable column `cancel_reason`. The column is in migration `0001`.

**Close on award.** `awardComparison` sets the RFQ to `closed` in the same transaction as the orders.

**Guards.** `createComparison`, `submitComparison` and `awardComparison` require the RFQ to be `sent`. Before this change `createComparison` also accepted `closed`. No flow depends on that, and a second approved comparison would make duplicate orders. A comparison that is `submitted` when its RFQ is cancelled cannot happen, because of the refusal above.

**Quotation lines in a comparison.** `createComparison` requires the chosen quotation to be `submitted`. `awardComparison` already requires it. With this check, a line of a draft quotation is never referenced, so `updateQuotation` can replace lines.

**Rejected comparison.** No change. `resumeComparison` with `rejected` sets `cancelled` and keeps the reason in `holdReason`. The host makes a new comparison.

**Expired quotations.** The stored status stays `submitted`. The award step and the justification rule use the stored status and `validUntil`. The output status is derived: `submitted` with `validUntil < today` reads as `expired`. `today` comes from `todayOf`. This applies to `getQuotation`, `listQuotations` and the `compareQuotations` offers (new field `status`). `compareQuotations` keeps its current `expired` flag and keeps expired offers. `listQuotations({ status })` translates:

- `submitted` → stored `submitted` and `validUntil >= today`;
- `expired` → stored `submitted` and `validUntil < today`;
- `draft` → stored `draft`.

### D6. `requisitionStatus`

`requisitionStatus({ requisitionId })` returns `{ requisitionId, status, lines: [{ lineId, requested, onRfqs, ordered }] }`. Permission `procurement.read`. It is a read and takes no lock.

- `requested`: the requisition line quantity.
- `onRfqs`: the sum of RFQ line quantities with this `purchase_requisition_line_id`, on RFQs that are not `cancelled`. Draft RFQs count.
- `ordered`: the sum of order line quantities with this `purchase_requisition_line_id`, on orders that are `submitted`, `open` or `closed`.

Sums use the existing `qtyAdd`. Order lines made with `requisitionLineId` directly (no RFQ) count in `ordered`. A partial award does not change `onRfqs`.

### D7. `setBudgetPolicy`

`setBudgetPolicy({ id, rowVersion, policy })`. `policy` is the full object `{ requisition, order, actual }`, each `stop`, `warn` or `ignore`.

- **Status.** The budget must be `approved`. A budget with a revision on hold is `submitted`, so it is refused with `BUDGET_INVALID_TRANSITION`.
- **Row version.** Checked with `requireVersion`. The call adds 1.
- **Permission.** The service declares `budget.write`. The handler also requires `budget.approve` when any stage moves to a weaker action (`stop` → `warn` or `ignore`, `warn` → `ignore`). It uses `ctx.can`. The system actor and internal calls pass.
- **Effect.** `matchingLines` reads `policy` from the budget header on each call, so the new policy applies from the next `check`, `commit` or `consume`. Commitments and holds do not change.
- **Audit.** `budget.policy` with the old and new policy in `data`. No event.
- **No `thresholds`.** Changing thresholds needs `syncMonitors` on every line (ledger monitors). The host does not need it. A later change can add it.

**Alternative.** Send the policy change through the approval engine like `reviseBudget`. Rejected for now. The host only raises controls, and the permission rule covers the risk of lowering them.

### D8. Errors, endpoints, clients

- New error `PROCUREMENT_VERSION_CONFLICT` (409) with a message.
- New endpoints, all `POST`: `/procurement/rfqs/list`, `/procurement/quotations/list`, `/procurement/comparisons/list`, `/procurement/receipts/list`, `/procurement/returns/list`, `/procurement/{requisitions,rfqs,quotations,orders,receipts}/update`, `/procurement/rfqs/cancel`, `/procurement/requisitions/status`, `/budget/budgets/policy`.
- `endpoints.ts` is the only list. The client types follow it.

## Risks / Trade-offs

- **[A new migration for procurement]** → The change is additive with defaults. `scripts/bundle.mjs` and `pack-check` must carry `0001` into the umbrella package. A task checks this.
- **[GIN indexes slow writes]** → The line tables are small per organization. The cost is low against the list benefit. A later change can drop an index.
- **[Breaking list output]** → In 0.x this is allowed. The repository has one caller (a test), and the changeset lists it.
- **[Mixed-dimension documents skip scoped rules]** → The host must enforce one value per document (D1). The README says so.
- **[A pending comparison blocks `cancelRfq`]** → The user must reject it first. The error names the transition.
- **[Weakening a policy needs `budget.approve`]** → A role that holds only `budget.write` cannot lower a control. This is the intended result.
- **[Lists load lines for each page]** → One extra query for each page, with `limit` at most 200.

## Migration Plan

1. Release 0.4.0. Hosts run the procurement migration `0001` with their normal migrate step.
2. Hosts that call `listRequisitions` or `listOrders` read `items` from the result.
3. Hosts that want project routing add scope-scoped approval rules. Rules in use do not change.
4. Rollback: drop the added columns and indexes. No data is lost, because the new columns hold no data that the old code reads.

## Open Questions

- Should `setBudgetPolicy` take `thresholds` in a later change? It needs monitor re-sync.
- Should `accounting.listDocuments` move to a `(createdAt, id)` keyset too? Its create services accept a caller `id`, so it has the same limit.
