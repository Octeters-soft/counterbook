# Counter Book

**Headless business-core plugins for TypeScript**: a double-entry ledger, accounting, inventory,
procurement, budgets and access control. You install them into your own app, the way you install
[better-auth](https://github.com/better-auth/better-auth). They own their tables and their API,
and you own the UI.

> **Status: `0.1.0`, an early release.** In `0.x` a minor version may break your code; read the
> changelog before upgrading.

```bash
pnpm add counterbook
```

```ts no-check
const core = createCore({
  database: drizzleAdapter(db),
  plugins: [platform({ identity }), ledger(), party(), accounting()],
});

await core.api.accounting.createJournal(journal, ctx); // or POST /api/accounting/journals
```

## What you get

- **Headless.** Typed services, a fetch-API HTTP handler, events, Zod schemas. No UI.
- **Only the ledger writes balances.** Money, stock and budget commitments live in separate
  ledger books, so every report adds up.
- **Posted means immutable.** Corrections are reversals plus new entries, with an audit trail.
- **One database, one transaction.** A call that touches several plugins commits or rolls back
  as one.
- **No floats.** Amounts are `bigint` minor units (`500_000n` is 5,000.00); quantities and rates
  are decimals.
- **Multi-tenant.** Every row belongs to an organization, and a suite checks that no service
  leaks across organizations.
- **Country-free and industry-free.** Charts of accounts, tax and statutory rules come from
  country packs; industry features come from your own plugins, through extension points.

## What's inside

One package, `counterbook`, brings every part at one matching version. Import each
part from its own path:

| Import from               | What it does                                                                 |
| ------------------------- | ---------------------------------------------------------------------------- |
| `counterbook`             | `createCore()`, plugin contract, transactions, events, migrations, HTTP      |
| `counterbook/platform`    | Organizations, members, roles, grants, scopes (branches), API clients        |
| `counterbook/ledger`      | Double-entry ledger: books, balanced transactions, holds, balances, monitors |
| `counterbook/party`       | Customers, suppliers and other parties, with contacts and addresses          |
| `counterbook/item`        | Items, categories, units of measure, price history                           |
| `counterbook/accounting`  | Chart of accounts, journals, invoices and bills, payments, periods, reports  |
| `counterbook/inventory`   | Locations, stock movements, valuation, transfers, counts                     |
| `counterbook/budget`      | Budgets, commitments, actuals, threshold alerts                              |
| `counterbook/procurement` | Requisition, quotation, purchase order, goods receipt, 3-way-matched bill    |
| `counterbook/client`      | A typed client for the HTTP endpoints, for browsers and other services       |

Register only what you need in `createCore`. The rest is installed but never loaded. For
tests, import **`counterbook/test-utils`**: test databases, test actors and the tenant isolation
suite.

Still to come: fixed assets, HR and payroll (v0.2).

## Requirements

- Node.js 22 or later
- PostgreSQL 16 or later

## Installation

```bash
pnpm add counterbook drizzle-orm pg
pnpm add -D vitest testcontainers @testcontainers/postgresql   # only for counterbook/test-utils
```

npm and yarn work too. In `0.x`, pin the exact version in `package.json` (`"0.1.0"`, not a `^`
range). See [Installing](docs/guides/installing.md) for peer dependencies and migrations.

## Quick start

### Create the core

```ts
// src/counterbook.ts
import { createCore, drizzleAdapter } from 'counterbook';
import { platform, simpleIdentity } from 'counterbook/platform';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { accounting } from 'counterbook/accounting';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Who is calling: your own login decides (a JWT, a session cookie, a proxy header).
const identity = simpleIdentity({
  resolveUser: async (request) => {
    const userId = await myUserFromRequest(request); // your code
    return userId ? { userId } : null; // the organization comes from x-counterbook-organization
  },
});

export const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: [platform({ identity }), ledger(), party(), accounting()],
  http: { basePath: '/api', resolveCallContext: (request) => identity.resolveCallContext(request) },
});

export default core; // for the counterbook CLI
```

Already on better-auth? Use `betterAuthIdentity()` instead, and better-auth's organizations and
members become Counter Book's. See [Access control](docs/guides/access-control.md).

### Migrate and start

Every package ships its own migrations. Apply them at startup:

```ts
await core.migrate();
await core.start(); // delivers events after each commit
```

or from the command line, against the built config: `pnpm exec counterbook migrate --config
./dist/counterbook.js` (`--status` lists what is pending). Run it again after every upgrade.

### Use it

Calls go through `core.api.<plugin>.<service>(input, ctx)`, where `ctx` says who is calling and
in which organization:

```ts
// When someone signs up in your app, create their organization with them as its owner.
await core.api.platform.createOrganization(
  { ownerUserId: 'user_1' },
  { actor: { type: 'system', reason: 'sign-up' }, organizationId: 'org_1' },
);
const ctx = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;

const books = core.api.accounting;
await books.setup(
  {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  },
  ctx,
);
await books.createFiscalYear({ code: 'FY26', startDate: '2026-01-01', layout: 'monthly' }, ctx);
await books.createAccount({ code: '1010', name: 'Bank', type: 'asset', subtype: 'bank' }, ctx);
await books.createAccount(
  { code: '3000', name: 'Owner capital', type: 'equity', subtype: 'equity' },
  ctx,
);

// Amounts are bigint minor units: 500_000n is 5,000.00 USD.
const draft = await books.createJournal(
  {
    kind: 'journal',
    postingDate: '2026-03-01',
    currency: 'USD',
    description: 'Owner investment',
    lines: [
      { account: { code: '1010' }, debit: 500_000n },
      { account: { code: '3000' }, credit: 500_000n },
    ],
  },
  ctx,
);
await books.submitDocument({ documentType: 'accounting.journal', id: draft.id }, ctx);

const report = await books.trialBalance({ asOf: '2026-03-31' }, ctx);
// report.rows: Bank debit 500000n, Owner capital credit 500000n; report.totals balance.
```

A real chart of accounts usually comes from a country pack in one call
(`applyCoaTemplate({ templateId })`); see [Accounting](docs/guides/accounting.md).

### Serve it over HTTP

`core.handler` is a fetch handler, `(request: Request) => Promise<Response>`, so it mounts in
any modern framework:

```ts no-check
// Hono
app.all('/api/*', (c) => core.handler(c.req.raw));

// Next.js (app/api/[...path]/route.ts)
const handler = (request: Request) => core.handler(request);
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };

// Bun
Bun.serve({ fetch: (request) => core.handler(request) });
```

Every service has a route, such as `GET /api/accounting/accounts` or `POST /api/accounting/journals`.
The organization goes in a header:

```bash
curl http://localhost:3000/api/accounting/accounts \
  -H 'x-counterbook-organization: org_1' \
  -H 'authorization: Bearer <your app session>'
```

Another system (a sync job, an integration) can call with an API key instead. Create one with
`platform.createApiClient`, and let the handler accept keys:

```ts
import { createCore } from 'counterbook';
import { apiKeyResolver, platform } from 'counterbook/platform';

// Bearer oc_… keys first, then your users. The resolver needs the core, so it is made after it.
let resolve = (request: Request) => identity.resolveCallContext(request);
export const core = createCore({
  database,
  plugins: [platform({ identity })], // …as above
  http: { basePath: '/api', resolveCallContext: (request) => resolve(request) },
});
resolve = apiKeyResolver(identity, core);
```

### Call it from a browser or another service

`counterbook/client` is a typed client for these routes. It has no runtime dependencies, and
each package's `/client` subpath brings only its endpoint list, never server code:

```ts
import { createClient } from 'counterbook/client';
import { accountingClient } from 'counterbook/accounting/client';

const api = createClient({ baseURL: '/api', plugins: [accountingClient()] });
const accounts = await api.accounting.listAccounts({ type: 'asset' }); // typed; amounts are strings
```

See [The typed client](docs/guides/client.md).

## Access control

`counterbook/platform` checks every call. The organization's owner holds every permission;
everyone else gets roles, organization-wide or at a scope such as a branch:

```ts
const owner = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;
await core.api.platform.addMember({ userId: 'user_2' }, owner);
const clerk = await core.api.platform.createRole(
  { key: 'clerk', name: 'Clerk', permissions: ['accounting.read', 'ledger.*'] },
  owner,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id }, owner);
```

No one can grant more than they hold. Scopes, better-auth, API clients and errors are in
[Access control](docs/guides/access-control.md).

## Testing your code

`counterbook/test-utils` gives each test file its own PostgreSQL database (Docker, through
Testcontainers) and test actors:

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { globalSetup: ['counterbook/test-utils/global-setup'] },
});

// a test
import { allowAllAuthorizer, createTestCore, testCallContext } from 'counterbook/test-utils';
import { ledger } from 'counterbook/ledger';

const t = await createTestCore({ plugins: [ledger(), myPlugin(), allowAllAuthorizer()] });
await t.core.api.my.doThing({}, testCallContext());
await t.close();
```

If you write plugins, run the tenant isolation suite over your services: see the
[test-utils README](packages/test-utils/README.md#tenant-isolation-suite).

## Upgrading

1. Read the changelog for the new version (`node_modules/counterbook/CHANGELOG.md`).
2. Bump `counterbook` to the new exact version.
3. Run the migrations (`core.migrate()` or `counterbook migrate`).

## Documentation

**Guides**

- [Getting started](docs/guides/getting-started.md)
- [Installing](docs/guides/installing.md)
- [Access control](docs/guides/access-control.md)
- [Accounting](docs/guides/accounting.md)
- [Using the ledger](docs/guides/ledger.md)
- [Parties](docs/guides/party.md)
- [Items](docs/guides/item.md)
- [Retries, offline clients and personal data](docs/guides/idempotency-and-pii.md)
- [The typed client](docs/guides/client.md)

**Writing a plugin:** [`counterbook` README](packages/core/README.md).

**Examples:** [`examples/`](examples/) holds a host app that installs every package, a country
pack, and an industry plugin (an events agency).

## Developing Counter Book

```bash
corepack enable
pnpm install
pnpm check        # lint, licences, types and every test (needs Docker)
pnpm check:pack   # after pnpm build: what a consumer would install
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Releases are cut by pushing a version tag; see
[Installing](docs/guides/installing.md#for-maintainers-releasing).

## Licence

[MIT](LICENSE).
