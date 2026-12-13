---
'counterbook': patch
---

Works with drizzle-orm 1.0 as well as 0.45.

- Ledger balances name every computed column in each part of their union. drizzle-orm 1.0 refused the unnamed ones, so balances, the general ledger, trial balance, profit and loss, balance sheet, and every posting that checks a balance (stock, budgets, procurement, payments) failed with an "alias" error.
- The `drizzle-orm` peer range is now `^0.45.4 || ^1.0.0-rc.6`.

The type declarations are still built against drizzle-orm 0.45. A host on drizzle-orm 1.0 type-checks with `skipLibCheck: true`.
