# Counter Book · platform

Role-based access control for every Counter Book plugin. Users and membership come from one of two
identity pathways: **simple** (your own login, members kept in `cb_platform.organization_member`) or
**better-auth** (its sessions, organizations and `member` table). Roles, grants and the
permission check are the same for both. Full guide: [Access control](../../docs/guides/access-control.md).
Platform also runs approvals ([guide](../../docs/guides/approvals.md)) and encrypts the PII store
([guide](../../docs/guides/pii-encryption.md)).

## Quick start (better-auth pathway)

```ts
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins/organization';
import { createCore } from 'counterbook';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { platform } from 'counterbook/platform';
import { betterAuthIdentity, counterbookOrganizationHooks } from 'counterbook/platform/better-auth';
import type { BetterAuthMemberTable } from 'counterbook/platform/better-auth';

// `member` is better-auth's member table in your Drizzle schema (its CLI generates it).
declare const member: BetterAuthMemberTable;

const auth = betterAuth({
  database: pool,
  plugins: [organization({ organizationHooks: counterbookOrganizationHooks(() => core) })],
});
const identity = betterAuthIdentity({
  auth,
  memberTable: member,
  roleMap: { admin: 'administrator' },
});
const core = createCore({
  database,
  plugins: [platform({ identity }), item(), ledger()],
  http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
});
```

- better-auth's `owner` holds every permission; `admin` and `member` hold what `roleMap` maps
  them to, or nothing. Members, invitations and removal stay in better-auth.
- The organization is the `x-counterbook-organization` header, else the session's active one.
- The hook deletes a removed member's grants; `pruneGrants({})` (system actor) catches any it
  missed. A non-member's grants never count either way.
- `better-auth` is an optional peer dependency, needed only for this subpath.

## Quick start (simple pathway)

```ts
import { createCore } from 'counterbook';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { platform, simpleIdentity } from 'counterbook/platform';

declare function verifyMyJwt(header: string | null): Promise<{ sub: string; org: string } | null>;

const identity = simpleIdentity({
  // Your own login decides who the user is: a verified JWT, a session cookie …
  resolveUser: async (request) => {
    const claims = await verifyMyJwt(request.headers.get('authorization'));
    return claims ? { userId: claims.sub, organizationId: claims.org } : null;
  },
});

const core = createCore({
  database,
  plugins: [platform({ identity }), item(), ledger()],
  http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
});

// When your app creates an organization, record its owner as the system actor.
await core.api.platform.createOrganization(
  { ownerUserId: 'user_1' },
  { actor: { type: 'system', reason: 'sign-up' }, organizationId: 'org_1' },
);
```

The owner holds every permission. Everyone else needs a role:

```ts
const owner = { actor: { type: 'user' as const, userId: 'user_1' }, organizationId: 'org_1' };
await core.api.platform.addMember({ userId: 'user_2' }, owner);
const clerk = await core.api.platform.createRole(
  { key: 'clerk', name: 'Clerk', permissions: ['item.read', 'ledger.*'] },
  owner,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id }, owner);
```

## Rules

- A user who is not a member of the call's organization is always refused.
- Role permissions are exact (`item.read`), a plugin wildcard (`ledger.*`) or `*`. Unknown ones
  are refused when a role is saved.
- Nobody can grant a role beyond what they hold at the grant's scope or above, or widen a role
  beyond what they hold organization-wide. The owner can (`PLATFORM_GRANT_ESCALATION`).
- Changes take effect on the next call; nothing is cached.
- Every member may call `myAccess` to see their own permissions, for example to hide buttons.
- The organization comes from `resolveUser` or the `x-counterbook-organization` header.
- `counterbook/platform/dev` has `headerIdentity()`, which trusts an `x-counterbook-user` header. Use
  it only in demos and tests.

## Scopes

Plugins declare scope types; organizations create the scopes:

```ts
import type { CallContext } from 'counterbook';
import { scopeTypesPoint } from 'counterbook/platform';
import type { Role } from 'counterbook/platform';
import { scopeDimension } from 'counterbook/platform/accounting';

declare const owner: CallContext;
declare const clerk: Role;

const branch = { type: 'branch', parents: [], asDimension: true };
// in your plugin: contributes: [contribute(scopeTypesPoint, branch), scopeDimension(branch)]

const north = await core.api.platform.createScope(
  { type: 'branch', code: 'N', name: 'North' },
  owner,
);
await core.api.platform.grant({ userId: 'user_2', roleId: clerk.id, scopeId: north.id }, owner);
```

- A grant at a scope covers that scope and everything under it, never its parent or siblings.
- A call may name scopes (`ctx.scopes`, or the `x-counterbook-scope: branch:<id>` header). Each
  must be covered. A call that names none needs the permission somewhere.
- Inside a service, check the entity's real scope with `requireScope(ctx, permission, scopeId)`
  and filter lists with `reachableScopes(ctx, permission)`. Both do nothing when platform is
  not installed.
- `scopeDimension(type)` makes the scopes of an `asDimension` type valid values of an
  accounting dimension, so a branch is set up once for both.

## API clients

Another system calls with `Authorization: Bearer oc_…` and acts through its own grants:

```ts
import { createCore } from 'counterbook';
import type { CallContext } from 'counterbook';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { apiKeyResolver, platform } from 'counterbook/platform';
import type { Role } from 'counterbook/platform';

declare const owner: CallContext;
declare const clerk: Role;

// The resolver needs the core, so it is made after it.
let resolve = (request: Request) => identity.resolveCallContext(request);
const core = createCore({
  database,
  plugins: [platform({ identity }), item(), ledger()],
  http: { basePath: '/api', resolveCallContext: (r) => resolve(r) },
});
resolve = apiKeyResolver(identity, core);

const { client, key } = await core.api.platform.createApiClient({ name: 'Shop sync' }, owner);
await core.api.platform.grant({ clientId: client.id, roleId: clerk.id }, owner);
```

- The key is shown once; only a SHA-256 of its secret is stored. `rotateApiKey` replaces it at
  once, `revokeApiClient` stops it, `expiresAt` is optional.
- A client never holds `platform.*` permissions except `access.self` and `scope.read`, whatever
  its roles say, and works only in its own organization.
