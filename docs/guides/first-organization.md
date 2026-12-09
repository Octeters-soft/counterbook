# The first organization

Sign-up and seeding run as a system actor. The owner already holds every permission, so this
sample never grants the owner a role. The person who signed up, and anyone they later invite,
call as a user. The journal in [Getting started](getting-started.md) uses that user context.

The full composition is [`examples/host-app`](../../examples/host-app/). `hostPlugins()` allows
every call while `hostPluginsWithPlatform` is the integrator path.

## 1. Seed with the system actor

```ts
const seed = {
  actor: { type: 'system', reason: 'sign-up' },
  organizationId: 'org_1',
} as const;

await core.api.platform.createOrganization({ ownerUserId: 'user_1' }, seed);
await core.api.platform.addMember({ userId: 'user_2' }, seed);
const clerk = await core.api.platform.createRole(
  { key: 'clerk', name: 'Clerk', permissions: ['accounting.read', 'ledger.*'] },
  seed,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id }, seed);
```

`user_1` is the owner and is not given a role. `user_2` is a member, and the clerk role is
granted to `user_2` only. What a grant covers, including scopes, is in
[Access control](access-control.md).

## 2. Switch to the user

```ts
const user = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;

await core.api.accounting.setup(
  {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  },
  user,
);
await core.api.accounting.createFiscalYear(
  { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
  user,
);
```

Until `setup` has run, every other accounting call fails with `ACCOUNTING_NOT_SET_UP`. The
functional currency and its precision lock once anything is posted. A fiscal year is required
before posting.

## 3. A chart of accounts

Hand-built accounts:

```ts
const user = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;

await core.api.accounting.createAccount(
  { code: '1010', name: 'Bank', type: 'asset', subtype: 'bank' },
  user,
);
```

Or one template, contributed by a country pack. Applying it again replays. The template shape
is in [Accounting](accounting.md).

```ts
const user = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;

await core.api.accounting.applyCoaTemplate({ templateId: 'examplestan-standard' }, user);
```

## 4. Every later call names the organization

In process, pass `organizationId` on the call context, as `user` does above. Over HTTP, send
the `x-counterbook-organization` header. The handler reads it in
[Mount it in your app](mounting.md).
