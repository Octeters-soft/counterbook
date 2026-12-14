---
'counterbook': patch
---

Several supplier returns of one receipt line no longer credit the same billed units twice.

- Debit notes for a receipt line never add up to more than its posted bills, and each unit goes back at the price of its bill.
- A return of goods not yet billed clears their accrual in goods received not invoiced, for stock and non-stock lines. A difference from the stock cost goes to price variance.

Returns posted before this release are not corrected. A debit note that went over its bill has to be settled by hand.
