# Packages

The parts of counterbook. Each is a private workspace package; they are published together as
one package, [`counterbook`](counterbook/), and imported from its subpaths.

| Part                          | Import from               | Purpose                                                                                        |
| ----------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------- |
| [`core`](core/)               | `counterbook`             | `createCore()`, plugin contract, call pipeline, transactions, events, hooks, migrations, HTTP  |
| [`platform`](platform/)       | `counterbook/platform`    | Organizations, members, roles, grants, scopes, API clients, approvals, PII encryption          |
| [`ledger`](ledger/)           | `counterbook/ledger`      | Books, balanced transactions, holds, posting guards, balances and monitors                     |
| [`party`](party/)             | `counterbook/party`       | One party model with roles, contacts, addresses, tax identifiers and payout methods            |
| [`item`](item/)               | `counterbook/item`        | Items, categories, units of measure, price history                                             |
| [`accounting`](accounting/)   | `counterbook/accounting`  | Chart of accounts, periods, dimensions, vouchers, posting rules and financial reports          |
| [`inventory`](inventory/)     | `counterbook/inventory`   | Locations, stock movements, valuation, transfers, counts                                       |
| [`budget`](budget/)           | `counterbook/budget`      | Budgets, commitments and actuals in the budget book, policies and threshold monitors           |
| [`procurement`](procurement/) | `counterbook/procurement` | Requisitions, quotations, purchase orders, goods receipts, the bill match and supplier returns |
| [`client`](client/)           | `counterbook/client`      | A typed client for the HTTP endpoints, with no runtime dependencies                            |
| [`test-utils`](test-utils/)   | `counterbook/test-utils`  | Test database per file (Testcontainers), test actors, `allowAllAuthorizer()`                   |

`pnpm build && pnpm bundle` writes the publishable package to `counterbook/pkg`.
