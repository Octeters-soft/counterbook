# Counter Book

Headless business core for TypeScript: a double-entry ledger, accounting, inventory,
procurement, budgets and access control, installed into your own app. The plugins own their
tables and their API; you own the UI.

```bash
pnpm add counterbook drizzle-orm pg
```

One package brings every part at one matching version, plus the `counterbook` CLI.

## Imports

| Import from                        | Is                                           |
| ---------------------------------- | -------------------------------------------- |
| `counterbook`                      | core: `createCore`, `drizzleAdapter`, errors |
| `counterbook/money`                | money and decimal helpers                    |
| `counterbook/platform`             | access control, scopes, API clients          |
| `counterbook/platform/better-auth` | the better-auth pathway                      |
| `counterbook/ledger`               | the ledger                                   |
| `counterbook/party`                | parties                                      |
| `counterbook/item`                 | items                                        |
| `counterbook/accounting`           | accounting                                   |
| `counterbook/inventory`            | inventory                                    |
| `counterbook/budget`               | budgets                                      |
| `counterbook/procurement`          | procurement                                  |
| `counterbook/client`               | a typed client for the HTTP endpoints        |
| `counterbook/test-utils`           | test databases, test actors, isolation suite |

Each part's other subpaths are there too, under its name: `/ledger/schema`, `/platform/dev`,
`/accounting/testing` and so on.

```ts
import { createCore, drizzleAdapter } from 'counterbook';
import { platform, simpleIdentity } from 'counterbook/platform';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { accounting } from 'counterbook/accounting';
```

`counterbook/test-utils` needs `testcontainers`, `@testcontainers/postgresql` and `vitest` as
dev dependencies; nothing else does.

The quick start and guides are in the
[repository README](https://github.com/Octeters-soft/counterbook#readme).
