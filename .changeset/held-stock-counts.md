---
'counterbook': patch
---

Stock counts held for approval now correct stock properly when it moves while they wait.

- **Difference fixed at submission.** `submitCount` stores each line's counted − on hand, and approval applies that to whatever is on hand then. `getCount` and `listCounts` show it while the count is held.
- **Later movements.** Approval no longer fails with `STOCK_BACKDATED` when an item moved on a later date. The adjustment is dated on that later date.
- **Rejection needs a recount.** A rejected count loses its counted quantities. Call `recordCount` again before `submitCount`.
- **One pending count.** A count of an item that another held count at the location holds is refused with `INVENTORY_COUNT_PENDING`.
- **Approval amount.** Found stock with a unit cost is valued at that cost, so some counts that posted on submission are now held.

**When you upgrade:** reject the counts that are already waiting for approval and count them again. They have no stored difference, so approving one still loses the movements made while it waited.
