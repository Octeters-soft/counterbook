# Getting started

The smallest Counter Book app that can post a journal: one config, one organization, one
balanced entry, one trial balance. Node.js 22 or later and PostgreSQL 16 or later. In `0.x` a
minor version may break your code, so pin the exact version in `package.json` (`"0.1.0"`, not
`"^0.1.0"`). Install details are in [Installing](installing.md).

```bash
pnpm add counterbook drizzle-orm pg
```

## 1. Create the core

`accounting` depends on `ledger` and `party`. A core without `party` does not start:
`createCore` throws `CORE_CONFIG_INVALID`. Party is only registered here. The first customer
is in [Parties](party.md).

```ts
import { createCore, drizzleAdapter } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { platform, simpleIdentity } from 'counterbook/platform';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Who is calling: your own login decides (a JWT, a session cookie, a proxy header).
const identity = simpleIdentity({
  resolveUser: async (request) => {
    const userId = await myUserFromRequest(request);
    return userId ? { userId } : null;
  },
});

const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: [platform({ identity }), ledger(), party(), accounting()],
});

await core.migrate();
await core.start();

// Sign-up is not a user yet. The system actor creates their organization.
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
```

`migrate()` and `start()` run before the organization exists and before the journal is posted.
`report.rows` has Bank debit `500000n` and Owner capital credit `500000n`, and `report.totals`
balance. What `setup` locks, and a real chart of accounts, are in [Accounting](accounting.md).
Roles are in [The first organization](first-organization.md).

Login other than `simpleIdentity` is in [Access control](access-control.md).

## 2. Call it from your server or from a browser

Server code calls `core.api.<plugin>.<service>(input, ctx)`. Amounts there are `bigint`.

A browser or another service uses the typed client. Amounts on that path are strings. See
[The typed client](client.md). Mounting the HTTP handler is in [Mount it in your app](mounting.md).

The full composition is [`examples/host-app`](../../examples/host-app/). `hostPlugins()` allows
every call while `hostPluginsWithPlatform` is the integrator path.
