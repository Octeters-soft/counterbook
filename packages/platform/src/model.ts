// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { CallContext, DbTransaction } from '@counterbook/core';
import { z } from 'zod';

/** What an identity source knows about one user in one organization. */
export interface Membership {
  readonly member: boolean;
  readonly owner: boolean;
  /** Keys of counterbook roles the identity source grants organization-wide (better-auth `roleMap`). */
  readonly roles: readonly string[];
}

/**
 * Where users, organizations and membership come from. The two supported providers are
 * `simpleIdentity()` and `betterAuthIdentity()`; a host may write its own.
 */
export interface IdentityProvider {
  readonly id: 'better-auth' | 'simple' | (string & {});
  /** For core's HTTP adapter: the caller of a request, or null (401). */
  resolveCallContext(request: Request): Promise<CallContext | null>;
  /** Membership, read inside the call's transaction. */
  membership(tx: DbTransaction, organizationId: string, userId: string): Promise<Membership>;
  /**
   * Members the identity source itself gives an counterbook role, organization-wide (better-auth's
   * `roleMap`). Approval steps that name the role reach them too.
   */
  membersWithRole?(
    tx: DbTransaction,
    organizationId: string,
    roleKey: string,
  ): Promise<readonly string[]>;
  /** The organization's owners, the last resort for an approval stage with nobody. */
  owners?(tx: DbTransaction, organizationId: string): Promise<readonly string[]>;
}

/** A role a plugin suggests; `installRoleTemplates` copies it into an organization. */
export interface RoleTemplate {
  readonly key: string;
  readonly name: string;
  readonly description?: string;
  readonly permissions: readonly string[];
}

/**
 * A kind of scope (branch, site, project). Types are code, contributed by plugins.
 * `parents` lists the types a scope of this type sits under: with an empty
 * list it is always top level, otherwise it needs a parent of one of those types.
 */
export interface ScopeType {
  readonly type: string;
  readonly label?: string;
  readonly parents: readonly string[];
  /** Also an accounting dimension, through `scopeDimension()`. */
  readonly asDimension?: boolean;
}

export const identityPoint = extensionPoint<IdentityProvider>('platform.identity', {
  cardinality: 'one',
});
export const roleTemplatesPoint = extensionPoint<RoleTemplate>('platform.roleTemplates', {
  cardinality: 'many',
});
export const scopeTypesPoint = extensionPoint<ScopeType>('platform.scopeTypes', {
  cardinality: 'many',
});

export const PlatformScopeNotFound = defineError<{ scopeId: string }>('PLATFORM_SCOPE_NOT_FOUND', {
  status: 404,
});
export const PlatformScopeTypeUnknown = defineError<{ type: string }>(
  'PLATFORM_SCOPE_TYPE_UNKNOWN',
  { status: 422 },
);
export const PlatformScopeInvalid = defineError<{ scopeId?: string; reason: string }>(
  'PLATFORM_SCOPE_INVALID',
  { status: 422 },
);
export const PlatformScopeInactive = defineError<{ scopeId: string }>('PLATFORM_SCOPE_INACTIVE', {
  status: 409,
});

export const PlatformPermissionUnknown = defineError<{ permissions: string[] }>(
  'PLATFORM_PERMISSION_UNKNOWN',
  { status: 422 },
);
export const PlatformRoleNotFound = defineError<{ role: string }>('PLATFORM_ROLE_NOT_FOUND', {
  status: 404,
});
export const PlatformRoleInUse = defineError<{ role: string; grants: number }>(
  'PLATFORM_ROLE_IN_USE',
  { status: 409 },
);
export const PlatformGrantEscalation = defineError<{ permissions: string[] }>(
  'PLATFORM_GRANT_ESCALATION',
  { status: 403 },
);
export const PlatformNotMember = defineError<{ userId: string }>('PLATFORM_NOT_MEMBER', {
  status: 404,
});
export const PlatformMemberInvalid = defineError<{ userId: string; reason: string }>(
  'PLATFORM_MEMBER_INVALID',
  { status: 409 },
);
export const PlatformClientNotFound = defineError<{ clientId: string }>(
  'PLATFORM_CLIENT_NOT_FOUND',
  { status: 404 },
);

/** Members are managed by the identity source (better-auth), not by platform's services. */
export const PlatformMembersExternal = defineError<{ identity: string }>(
  'PLATFORM_MEMBERS_EXTERNAL',
  { status: 409 },
);

export const memberAdded = defineEvent({
  type: 'platform.member.added',
  version: 1,
  schema: z.object({ userId: z.string(), owner: z.boolean() }),
});
export const memberRemoved = defineEvent({
  type: 'platform.member.removed',
  version: 1,
  schema: z.object({ userId: z.string(), grants: z.number().int() }),
});
export const ownershipTransferred = defineEvent({
  type: 'platform.member.ownershipTransferred',
  version: 1,
  schema: z.object({ from: z.string(), to: z.string() }),
});
export const accessChanged = defineEvent({
  type: 'platform.access.changed',
  version: 1,
  schema: z.object({
    userId: z.string().nullable(),
    /** Set instead of `userId` when the grant is an API client's. */
    clientId: z.string().nullable().optional(),
    roleId: z.string().nullable(),
    change: z.enum(['granted', 'revoked', 'roleUpdated', 'roleDeleted']),
  }),
});

export const apiClientChanged = defineEvent({
  type: 'platform.apiClient.changed',
  version: 1,
  schema: z.object({
    clientId: z.string(),
    change: z.enum(['created', 'rotated', 'revoked']),
  }),
});

export const scopeCreated = defineEvent({
  type: 'platform.scope.created',
  version: 1,
  schema: z.object({ scopeId: z.string(), type: z.string(), parentId: z.string().nullable() }),
});
export const scopeMoved = defineEvent({
  type: 'platform.scope.moved',
  version: 1,
  schema: z.object({
    scopeId: z.string(),
    from: z.string().nullable(),
    to: z.string().nullable(),
  }),
});

export const platformEvents = {
  scopeCreated,
  scopeMoved,
  memberAdded,
  memberRemoved,
  ownershipTransferred,
  accessChanged,
  apiClientChanged,
};
