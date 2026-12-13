# Access control

This guide is for host apps and plugin authors. It covers how `counterbook/platform` decides who
may call what, on either of its two identity pathways, and what a plugin does to respect
scopes.

## 1. Choose a pathway

Roles, grants, scopes and the permission check are the same on both pathways. Only where users,
sessions and membership come from differs.

| You have…                                        | Use                    | Members live in                   |
| ------------------------------------------------ | ---------------------- | --------------------------------- |
| better-auth with its organization plugin         | `betterAuthIdentity()` | better-auth's `member`            |
| Your own login (JWT, session cookie, proxy auth) | `simpleIdentity()`     | `cb_platform.organization_member` |
| A demo or a test                                 | `headerIdentity()`     | `cb_platform.organization_member` |

Without platform, core calls whatever `core.authorizer` the host installs, and the scope helpers
below do nothing.

## 2. The better-auth pathway

better-auth stays in charge of sign-up, sessions, organizations, invitations and members.
Counter Book reads its `member` table, in the same transaction as the call, so a removed member is
refused on their next call.

```ts
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins/organization';
import { createCore, drizzleAdapter } from 'counterbook';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { platform } from 'counterbook/platform';
import { betterAuthIdentity, counterbookOrganizationHooks } from 'counterbook/platform/better-auth';
import type { BetterAuthMemberTable } from 'counterbook/platform/better-auth';
import { drizzle } from 'drizzle-orm/node-postgres';

// better-auth's `member` table, from the Drizzle schema its CLI writes for you.
declare const member: BetterAuthMemberTable;

const auth = betterAuth({
  database: pool,
  plugins: [organization({ organizationHooks: counterbookOrganizationHooks(() => core) })],
  // …
});
const identity = betterAuthIdentity({
  auth,
  memberTable: member,
  roleMap: { admin: 'administrator' }, // optional
});
const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: [platform({ identity }), item(), ledger()],
  http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
});

// Route /api/auth/* to better-auth and the rest of /api to counterbook.
const handle = (r: Request) =>
  new URL(r.url).pathname.startsWith('/api/auth/') ? auth.handler(r) : core.handler(r);
```

The host app does exactly this in `examples/host-app/src/auth.ts`, and
`test/better-auth.test.ts` runs sign-up, an invitation, a scoped grant and a removal over
HTTP.

- **The organization** of a call is the `x-counterbook-organization` header, otherwise the
  session's active organization. Either way the user must be a member of it.
- **better-auth's `owner` role** holds every Counter Book permission. `admin` and `member` hold
  none unless `roleMap` maps them to Counter Book role keys. A mapped key with no role in the
  organization grants nothing. A member with several roles (`member,admin`) gets each mapping.
- **Changing a better-auth role** takes effect on the next call. Nothing is cached.
- **Removal:** grants count only while the user is a member. `counterbookOrganizationHooks` deletes
  a removed member's grants at once; `platform.pruneGrants({})`, run by the system actor in each
  organization, catches any the hook missed. Both are tidying, not security.
- **Members are better-auth's.** `platform.addMember`, `removeMember`, `transferOwnership`,
  `listMembers` and `createOrganization` refuse with `PLATFORM_MEMBERS_EXTERNAL`.
- **Grants need membership.** Granting a role to a user who has not joined yet fails with
  `PLATFORM_NOT_MEMBER`, so grant after the invitation is accepted.
- `memberTable` must have `organizationId`, `userId` and `role`; `betterAuthIdentity` throws at
  construction otherwise.
- better-auth's own access control (`createAccessControl`, `hasPermission`) keeps working for
  your own resources. Counter Book does not read it.

## 3. The simple pathway

You say who the user is; platform keeps the member list.

```ts
import { simpleIdentity } from 'counterbook/platform';

// Your code: checks the token and returns its claims, or null.
declare function verifyMyJwt(header: string | null): Promise<{ sub: string; org: string } | null>;

const identity = simpleIdentity({
  resolveUser: async (request) => {
    const claims = await verifyMyJwt(request.headers.get('authorization'));
    return claims ? { userId: claims.sub, organizationId: claims.org } : null;
  },
});

// When your app creates an organization, record its owner as the system actor:
await core.api.platform.createOrganization(
  { ownerUserId: 'user_1' },
  { actor: { type: 'system', reason: 'sign-up' }, organizationId: 'org_1' },
);
```

The owner then manages members with `addMember`, `removeMember` (which deletes that member's
grants in the same transaction) and `transferOwnership`. There is one owner per organization.

## 4. Roles and grants

```ts
const owner = { actor: { type: 'user', userId: 'user_1' }, organizationId: 'org_1' } as const;
const clerk = await core.api.platform.createRole(
  { key: 'clerk', name: 'Clerk', permissions: ['item.read', 'ledger.*'] },
  owner,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id }, owner);
```

- A permission is exact (`item.read`), a plugin wildcard (`ledger.*`) or `*`. Unknown ones are
  refused when a role is saved (`PLATFORM_PERMISSION_UNKNOWN`). `listPermissions` shows the
  catalogue of every installed plugin.
- **No escalation.** Only the owner may grant a role beyond what they hold themselves, at the
  grant's scope or above, or widen a role beyond what they hold organization-wide
  (`PLATFORM_GRANT_ESCALATION`).
- **Grants are administered where they are.** `grant` and `revoke` need `platform.grant.manage`
  at the grant's scope or above, or organization-wide for an organization-wide grant. So a
  branch admin grants and revokes inside their branch only, and `listGrants` shows them only
  those grants. Revoking needs no hold on the role: it only takes access away.
- **Organization administration needs an organization-wide grant.** Members, roles, scopes, API
  clients, PII keys and approval rules belong to the whole organization, so their services are
  `organizationWide`: a grant at a scope, or a scope named on the call, does not reach them.
  Give real administrators their role organization-wide.
- Plugins may suggest roles through `roleTemplatesPoint`; `installRoleTemplates` copies them
  into an organization and keeps any edits made since.
- Every member may call `myAccess` to see their own permissions, for example to hide buttons.
- Three permissions are for the system actor only: `platform.organization.create`,
  `platform.grant.prune` and `platform.client.verify`.

## 5. Scopes

Plugins declare scope types; organizations create the scopes and grant roles at them.

```ts
import type { CallContext } from 'counterbook';
import { scopeTypesPoint } from 'counterbook/platform';
import type { Role } from 'counterbook/platform';
import { scopeDimension } from 'counterbook/platform/accounting';

declare const owner: CallContext; // from section 4
declare const clerk: Role;

const branch = { type: 'branch', parents: [], asDimension: true };
// in a plugin: contributes: [contribute(scopeTypesPoint, branch), scopeDimension(branch)]

const north = await core.api.platform.createScope(
  { type: 'branch', code: 'N', name: 'North' },
  owner,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id, scopeId: north.id }, owner);
```

- A grant at a scope covers it and everything under it, never its parent or siblings.
- A call may name scopes (the `x-counterbook-scope: branch:<id>` header or `ctx.scopes`). Each must
  belong to the organization (`NOT_FOUND` otherwise) and be covered. A call that names none
  needs the permission somewhere, and the service narrows what it touches (section 7), unless
  the service is `organizationWide`: then only an organization-wide grant counts.
- `scopeDimension(type)` makes the scopes of an `asDimension` type the values of an accounting
  dimension, so a branch is set up once for access and for reporting.
- An inactive scope (`updateScope({ active: false })`) keeps its history and grants and refuses
  new work (`PLATFORM_SCOPE_INACTIVE`).

## 6. API clients

An API client lets another system (an integration, a script, a back end) call Counter Book without a
user session. It belongs to one organization, works on both pathways, and acts as itself: audit
rows record `{ type: 'apiClient', clientId }`.

```ts
import { createCore } from 'counterbook';
import type { CallContext } from 'counterbook';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { apiKeyResolver, platform } from 'counterbook/platform';
import type { Role, Scope } from 'counterbook/platform';

declare const owner: CallContext; // from sections 4 and 5
declare const clerk: Role;
declare const north: Scope;

// Bearer keys first, then the identity (better-auth or simple) for everyone else. The resolver
// needs the core, so it is made after it.
let resolve = (request: Request) => identity.resolveCallContext(request);
const core = createCore({
  database,
  plugins: [platform({ identity }), item(), ledger()],
  http: { basePath: '/api', resolveCallContext: (request) => resolve(request) },
});
resolve = apiKeyResolver(identity, core);

const { client, key } = await core.api.platform.createApiClient({ name: 'Shop sync' }, owner);
// Store `key` now: it is shown once. Then give the client what it needs, nothing more.
await core.api.platform.grant({ clientId: client.id, roleId: clerk.id, scopeId: north.id }, owner);
```

The client calls with `Authorization: Bearer cbk_…`.

- **Keys** look like `cbk_<prefix>_<secret>`. Only a SHA-256 of the secret is stored; the prefix
  is shown in `listApiClients` so you can tell keys apart. A retry of `createApiClient` with the
  same `id` returns the client with `key: null`. Keys from 0.1 and 0.2 start with `oc_`; they
  keep working until 1.0, and rotating one returns a `cbk_` key.
- **`rotateApiKey`** returns a new key, and the old one stops working at once. The new key carries
  every grant of the client, so the caller must hold what those grants give, each at its grant's
  scope or above, as for `grant` (`PLATFORM_GRANT_ESCALATION` otherwise; the old key keeps
  working). **`revokeApiClient`** stops the client for good; its grants stay for the record and
  count for nothing. A client may also have an `expiresAt`.
- **Client administration** (`createApiClient`, `rotateApiKey`, `revokeApiClient`,
  `listApiClients`) needs `platform.client.manage` organization-wide.
- **Grants** work as for members: organization-wide or at a scope, with the same escalation
  rule. `listGrants({ clientId })` shows them.
- **A client never manages access.** Whatever its roles say, it does not hold `platform.*`
  permissions, except `platform.access.self` (`myAccess`, which lists the rest as `ignored`) and
  `platform.scope.read`. So a leaked key cannot create keys or grant itself more.
- **One organization.** The organization is always the client's own. A request with an
  `x-counterbook-organization` header naming another one gets `401`, as do unknown, malformed,
  rotated-away, revoked and expired keys.

## 7. In your plugin

The Authorizer checks the permission a service declares before the handler runs. When an
entity belongs to a scope, check the entity's own scope, not only what the caller claims:

```ts no-check
import { reachableScopes, requireScope } from 'counterbook/platform';

async handler(input, ctx) {
  await requireScope(ctx, 'events-agency.booking.create', input.branchId);
  // …
}

// In a list: 'all', or the set of scope ids the caller reaches.
const reach = await reachableScopes(ctx, 'events-agency.booking.read');
```

Both do nothing when platform is not installed, so a plugin can use them without making
platform a hard dependency. `examples/industry-plugin-example` does this for bookings.

A service that acts on the whole organization, such as its settings, declares
`organizationWide: true`. The Authorizer then allows only a caller holding the permission
organization-wide, whatever scopes the call names:

```ts no-check
configure: defineService({
  permission: 'my-plugin.settings.manage',
  kind: 'mutation',
  organizationWide: true,
  // …
}),
```

A host that installs its own Authorizer receives the flag as `request.organizationWide` and must
honour it.

## 8. Test that it holds

`counterbook/test-utils/isolation` sweeps every service in your host as another organization's
owner and as its API client, with inputs built from each service's schema and aimed at a seeded
organization A. It reports reads that return A's data, writes that change it, rows that point
at it, and services it could not reach. `crossScope` cases check what this section's helpers
are for: a caller who holds a permission at one branch, acting at a sibling branch.

```ts no-check
cases: isolationCases('events-agency', {
  listBookings: {
    crossScope: () => ({
      permission: 'events-agency.booking.read',
      allowedScopeId: north,
      input: { contactId },
      hiddenIds: [southBooking], // must not appear in the answer
    }),
  },
}),
```

`examples/host-app/test/tenant-isolation.test.ts` runs it over every plugin; the
[test-utils README](../../packages/test-utils/README.md#tenant-isolation-suite) has the options
and what the suite does not see.

## 9. Errors

| Code                          | Status | When                                                                                      |
| ----------------------------- | ------ | ----------------------------------------------------------------------------------------- |
| `FORBIDDEN`                   | 403    | Not a member, or the permission is not held there (or not organization-wide, when needed) |
| `ORGANIZATION_REQUIRED`       | 400    | The call has no organization (no header, no active one)                                   |
| `PLATFORM_GRANT_ESCALATION`   | 403    | Granting, widening or rotating a client key beyond what you hold                          |
| `PLATFORM_PERMISSION_UNKNOWN` | 422    | A role names a permission no plugin declares                                              |
| `PLATFORM_NOT_MEMBER`         | 404    | Granting to, or removing, a user who is not a member                                      |
| `PLATFORM_MEMBERS_EXTERNAL`   | 409    | Member services on the better-auth pathway                                                |
| `PLATFORM_ROLE_IN_USE`        | 409    | Deleting a role that is still granted                                                     |
| `PLATFORM_SCOPE_NOT_FOUND`    | 404    | A scope that is not the organization's                                                    |
| `PLATFORM_SCOPE_INACTIVE`     | 409    | New work at an inactive scope                                                             |
| `PLATFORM_CLIENT_NOT_FOUND`   | 404    | Granting to, rotating or revoking an unknown client; granting to a revoked or expired one |
