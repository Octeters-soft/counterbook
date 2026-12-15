## Why

A stock count held for approval does not correct stock properly if anything moves while it waits. Both cases below were reproduced on 0.5.0: 1,100 recorded, 400 counted, then 10 issued before approval.

| Issue dated           | Today                                                       | Expected |
| --------------------- | ----------------------------------------------------------- | -------- |
| Same day as the count | Approves, leaving 400 on hand. The 10 issued are lost.      | 390      |
| The day after         | Approval fails with `STOCK_BACKDATED`. 1,090 stays on hand. | 390      |

`submitCount` compares nothing and stores nothing; `postCount` works out `counted − on hand` at approval, and dates the adjustment on the count's date.

The first host, construction-erp-v2, puts every count under approval (`add-inventory` change), and sites issue material daily, so both cases would happen routinely. Its stock count screens wait for this release (0.5.1).

## What Changes

- **Difference fixed at submission.** `submitCount` stores each line's `counted − on hand`. Approval applies that difference to whatever is on hand then.
- **Difference visible while held.** `getCount` and `listCounts` return `difference` for a submitted count, so approvers can see what they approve.
- **Rejection requires a recount.** Rejecting a held count clears its counted quantities. Resubmitting the old figures against newer stock would lose the movements made in between.
- **Approval no longer fails on later movements.** When a held count's items have moved on a later date, the adjustment posts on that later date.
- **One pending count per item and location.** Submitting an item that another submitted count at the same location already holds is refused with `INVENTORY_COUNT_PENDING`. Without this, two counts would each apply the same shortage.
- **Found stock counts towards the approval amount.** A gain with a unit cost is valued at that cost, as it posts. Today an item with nothing on hand adds nothing to the amount, so its found stock can skip approval.

## Capabilities

### New Capabilities

- `inventory-stock-counts`: how a count's difference is fixed, approved and posted.

### Modified Capabilities

None.

## Impact

- `packages/inventory`: `src/counts.ts`, `src/model.ts` (new error), the README's count section and tests.
- No migration: `stock_count_line.quantity_difference` already exists.
- No input or output shape changes. One new error code.
- Behaviour changes:
  - Held counts apply the difference found at submission.
  - A rejected count must be counted again before it can be resubmitted.
  - A second count of a pending item is refused, including one that would post at once.
  - The approval amount changes for gains with a unit cost, so a count that posted on submission may now be held.

## Non-goals

- Blocking stock movements while a count waits.
- Measuring the difference when each quantity is entered. Movements between entering a quantity and submitting are still part of the difference.
- Telling late paperwork from a later movement. A movement made before the count but entered after submission is applied twice (see the design's risks).
- Approval for transfers.

## Noticed, not part of this change

`listTransfers` and `listCounts` filter by location after applying their limit, so a location's older records can be missing. construction-erp-v2 does not depend on either. Worth its own issue.
