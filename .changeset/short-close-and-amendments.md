---
'counterbook': minor
---

Budget holds through short close, over-receipt, amendment and bill reversal.

- **Short close.** `closeOrder` keeps budget for goods received and not yet billed, so their bill posts. A later bill, return or receipt reversal lowers it. Orders closed before this release hold nothing: their bills count as actual under the budget's `actual` policy.
- **Over-receipt.** A bill for a receipt above the order quantity posts. It takes what the order holds and counts the rest as actual. A second bill on a spent hold does the same.
- **Budget.** `releaseCommitment` takes `keep`, the amount still to be held.
- **Reversed bills.** Reversing a purchase bill now takes its amount out of the budget, and the order holds its part again. New `budget.reverseConsumption`. Bills reversed before this release stay counted. Price variance journals and stock revaluation are still not undone.
- **Returns.** `openReceipts` counts a return of billed goods once, so units still waiting for their bill show as open.
- **Orders.** `cancelOrder` refuses an order billed before receipt. `requisitionStatus` counts a rejected or amended order that is in draft.
- **Outputs.** RFQ lines have `requisitionId`, quotations have `leadTimeDays` and `createdAt`, and `listReceipts` takes `partyId`.

**Breaking:** `amendOrder` returns the order as `draft` and no longer holds budget. Call `submitOrder` next, so the change gets the same checks and approval as a new order. It refuses a blocked supplier and an order billed before receipt, and `updateOrder` cannot change the supplier of an amended order.
