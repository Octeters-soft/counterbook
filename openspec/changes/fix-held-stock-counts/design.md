## Context

`packages/inventory/src/counts.ts`:

- `startCount` records `system_quantity`, for reference only.
- `submitCount` estimates an amount for the submission checks, then posts or holds.
- `postCount` computes `counted − on hand` and inserts adjustment movements dated `row.postingDate`. `resumeCount` calls it on approval.
- `valueLines` (`engine.ts`) refuses a movement dated before the latest one for the item and location, unless the caller has `inventory.backdate`.

## Goals / Non-Goals

**Goals:** an approved count corrects exactly the difference found at submission, whatever moved in between.

**Non-Goals:** as in the proposal.

## Decisions

### D1. Store the difference at submission

`submitCount` takes `lockStock` for all the count's items (sorted), computes each difference and writes `quantity_difference` for every line, zero included. `postCount` reads them.

`submitCount` reloads the lines after writing. The lines it loaded earlier have no difference, so passing them on would make `postCount` compute it again and a held count's response would show none.

A count submitted before the upgrade has no stored difference. `postCount` computes it at approval, as today, so no data migration is needed. Such a count keeps the old behaviour: movements made while it waited are lost. The changelog tells hosts to reject pending counts and count again.

- **Alternative:** freeze the items while a count waits. Rejected by the host: it would block goods receipts and issues for as long as approval takes.

### D2. Date of a held count's adjustment

`postCount` first takes `lockStock` for all the count's items (sorted), before it reads any stock or movement date. Gains and losses post as two movements, and each locks only its own items, so without this a later-dated issue could post in between and approval would fail with `STOCK_BACKDATED`. The movements' own locks are then already held.

When approval posts a count, the adjustment date is the later of the count's `postingDate` and the latest movement date of any item with a difference. The gain and loss movements use that one date, for their numbers and journals too. The count keeps its own `postingDate`.

A count that posts on submission keeps today's date rule, including `STOCK_BACKDATED`.

Taking a number locks its series until commit, and a movement takes its number before its stock locks. A count takes its stock locks first, so a manual adjustment of the same item at the same moment can deadlock with it. Postgres aborts one of the two and core retries it (`withRetries`). The number cannot be taken first, because its date depends on what the locks protect.

- **Alternative:** post backdated (`skipBackdateCheck`). Rejected: it starts a cost revaluation for a correction that is being made now.
- **Alternative:** require the approver to hold `inventory.backdate`. Rejected: approving a count is not backdating.

### D3. One pending count per item and location

`submitCount` refuses with `INVENTORY_COUNT_PENDING` (409, `{ itemId, stockCountId }`) when another `submitted` count at the location holds one of its items. It checks after taking the stock locks, so two submissions cannot both pass. Drafts may overlap. A rejected or cancelled count is no longer pending.

### D4. Rejection requires a recount

Rejecting a held count returns it to draft and clears `counted_quantity` and `quantity_difference` on every line. Resubmitting before `recordCount` fails with the existing `uncounted_lines`.

- **Alternative:** keep the quantities and compute the difference again. Rejected: with 400 counted against 1,100 and 10 issued after rejection, resubmitting would leave 400 on hand, not 390.
- **Alternative:** keep the stored difference. Rejected: an approver may reject because the figures are wrong, and if another count of the item posts meanwhile, the kept difference applies twice.

### D5. Approval amount

For each line with a difference, `submitCount` values it the way `postCount` will: a gain with a unit cost at that cost, anything else at the current average cost. A gain with no unit cost on an item with nothing on hand adds nothing; it cannot post without a cost.

## Risks / Trade-offs

- [A movement made before the count is entered after submission] → it is applied twice. With 10 issued before counting 400, but entered while the count is held, approval leaves 390 although the shelf has 400. Today's code leaves 400 when the issue is dated on the count date. → Enter pending receipts and issues before counting; the approver rejects the count for a recount. The README and the construction-erp-v2 team are told.
- [Rejection clears the counted quantities] → the rejected figures can no longer be read from the count.
- [Stock falls below the stored shortage before approval] → posting fails with `INVENTORY_INSUFFICIENT_STOCK`, the count stays submitted, and the approver rejects it for a recount.
- [The adjustment's date falls in a closed period] → posting fails as any journal does. The posting date cannot be changed, so the count is cancelled and a new one is counted.
- [A count with no unit cost gains an item that now has no stock] → `INVENTORY_NO_COST`, as today. Reject it and record a unit cost with the recount.
