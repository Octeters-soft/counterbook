// SPDX-License-Identifier: MIT
import { Forbidden, NotFound } from '@counterbook/core';
import type {
  Authorizer,
  DbTransaction,
  PermissionCatalogueEntry,
  ServiceContext,
} from '@counterbook/core';
import { and, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import {
  identityPoint,
  PlatformGrantEscalation,
  PlatformScopeInactive,
  PlatformScopeNotFound,
} from './model.js';
import type { IdentityProvider, Membership } from './model.js';
import { apiClient, role, roleAssignment, scope, scopeHierarchy } from './schema.js';

/** Every member may call these; they only show the caller their own access. */
export const SELF_PERMISSIONS: ReadonlySet<string> = new Set([
  'platform.access.self',
  // Own approval tasks, comments and delegations; the services check the caller.
  'platform.approval.self',
]);
/** Only the system actor may call these (organization bootstrap). */
export const SYSTEM_PERMISSIONS: ReadonlySet<string> = new Set([
  'platform.organization.create',
  'platform.grant.prune',
  'platform.client.verify',
]);

/**
 * The only platform permissions an API client may hold: a key that can manage
 * access would turn one leak into a lasting foothold.
 */
export const CLIENT_PLATFORM_PERMISSIONS: ReadonlySet<string> = new Set([
  'platform.access.self',
  'platform.scope.read',
  // Scheduled work a host runs with a key: neither changes who may do what.
  'platform.approval.self',
  'platform.approval.read',
  'platform.approval.escalate',
  'platform.pii.manage',
]);

/** Whether an API client may hold `permission` at all, whatever its roles say. */
export function clientMayHold(permission: string): boolean {
  return !permission.startsWith('platform.') || CLIENT_PLATFORM_PERMISSIONS.has(permission);
}

/** Who holds grants: a user (a member) or an API client. */
export type Principal =
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'client'; readonly clientId: string };

/** The principal behind an actor, or null for the system actor. */
export function principalOf(actor: ServiceContext['actor']): Principal | null {
  if (actor.type === 'user') return { kind: 'user', userId: actor.userId };
  if (actor.type === 'apiClient') return { kind: 'client', clientId: actor.clientId };
  return null;
}

/**
 * Whether a role permission covers a permission: exact, a plugin wildcard (`procurement.*`
 * covers every permission of plugin `procurement`), or `*`.
 */
export function covers(pattern: string, permission: string): boolean {
  if (pattern === '*' || pattern === permission) return true;
  if (!pattern.endsWith('.*')) return false;
  const plugin = pattern.slice(0, -2);
  return permission.startsWith(`${plugin}.`);
}

export function coveredBy(patterns: Iterable<string>, permission: string): boolean {
  for (const p of patterns) if (covers(p, permission)) return true;
  return false;
}

/** Role permissions that name no permission or plugin of the installed plugins. */
export function unknownPermissions(
  permissions: readonly string[],
  catalogue: readonly PermissionCatalogueEntry[],
): string[] {
  const ids = new Set(catalogue.map((c) => c.id));
  const plugins = new Set(catalogue.map((c) => c.pluginId));
  return permissions.filter((p) => {
    if (p === '*' || ids.has(p)) return false;
    return !(p.endsWith('.*') && plugins.has(p.slice(0, -2)));
  });
}

/** The catalogue permissions a set of role permissions stands for. */
export function expand(
  permissions: readonly string[],
  catalogue: readonly PermissionCatalogueEntry[],
): string[] {
  return catalogue.filter((c) => coveredBy(permissions, c.id)).map((c) => c.id);
}

export interface EffectiveAccess {
  /** A member, or an API client of the organization that is neither revoked nor expired. */
  readonly member: boolean;
  readonly owner: boolean;
  /** An API client: `platform.*` permissions beyond `clientMayHold` never count. */
  readonly client: boolean;
  /** Role permissions held organization-wide. */
  readonly organizationWide: readonly string[];
  /** Role permissions held at a scope and everything under it. */
  readonly scoped: readonly { readonly scopeId: string; readonly permissions: readonly string[] }[];
}

const NONE: EffectiveAccess = {
  member: false,
  owner: false,
  client: false,
  organizationWide: [],
  scoped: [],
};

/** Whether an API client exists in the organization and is neither revoked nor expired. */
export async function activeClient(
  tx: DbTransaction,
  organizationId: string,
  clientId: string,
): Promise<boolean> {
  if (!UUID.test(clientId)) return false;
  const [row] = await tx
    .select({ id: apiClient.id })
    .from(apiClient)
    .where(
      and(
        eq(apiClient.organizationId, organizationId),
        eq(apiClient.id, clientId),
        isNull(apiClient.revokedAt),
        or(isNull(apiClient.expiresAt), gt(apiClient.expiresAt, new Date())),
      ),
    );
  return row !== undefined;
}

/** Everything a principal holds in an organization, in one read of grants and roles. */
export async function effectiveAccess(
  tx: DbTransaction,
  identity: IdentityProvider,
  organizationId: string,
  principal: Principal,
  known?: Membership,
): Promise<EffectiveAccess> {
  const client = principal.kind === 'client';
  const membership: Membership = client
    ? {
        member: await activeClient(tx, organizationId, principal.clientId),
        owner: false,
        roles: [],
      }
    : (known ?? (await identity.membership(tx, organizationId, principal.userId)));
  if (!membership.member) return { ...NONE, client };
  const rows = await tx
    .select({ scopeId: roleAssignment.scopeId, permissions: role.permissions })
    .from(roleAssignment)
    .innerJoin(
      role,
      and(
        eq(role.organizationId, roleAssignment.organizationId),
        eq(role.id, roleAssignment.roleId),
      ),
    )
    .where(
      and(
        eq(roleAssignment.organizationId, organizationId),
        principal.kind === 'client'
          ? eq(roleAssignment.clientId, principal.clientId)
          : eq(roleAssignment.userId, principal.userId),
      ),
    );
  const organizationWide = rows.filter((r) => r.scopeId === null).flatMap((r) => r.permissions);
  if (membership.roles.length > 0) {
    const mapped = await tx
      .select({ permissions: role.permissions })
      .from(role)
      .where(
        and(eq(role.organizationId, organizationId), inArray(role.key, [...membership.roles])),
      );
    organizationWide.push(...mapped.flatMap((r) => r.permissions));
  }
  const scoped = rows
    .filter((r): r is { scopeId: string; permissions: string[] } => r.scopeId !== null)
    .map((r) => ({ scopeId: r.scopeId, permissions: r.permissions }));
  return { member: true, owner: membership.owner, client, organizationWide, scoped };
}

/** True when the access holds `permission` organization-wide (the owner holds everything). */
export function holdsEverywhere(access: EffectiveAccess, permission: string): boolean {
  if (access.client && !clientMayHold(permission)) return false;
  return access.owner || coveredBy(access.organizationWide, permission);
}

/** True when the access holds `permission` organization-wide or at any scope. */
export function holdsAnywhere(access: EffectiveAccess, permission: string): boolean {
  if (access.client && !clientMayHold(permission)) return false;
  return (
    holdsEverywhere(access, permission) ||
    access.scoped.some((s) => coveredBy(s.permissions, permission))
  );
}

/** True when the access holds `permission` organization-wide or at one of `ancestors`. */
export function holdsAt(
  access: EffectiveAccess,
  permission: string,
  ancestors: ReadonlySet<string>,
): boolean {
  if (access.client && !clientMayHold(permission)) return false;
  return (
    holdsEverywhere(access, permission) ||
    access.scoped.some((s) => ancestors.has(s.scopeId) && coveredBy(s.permissions, permission))
  );
}

export interface ScopeRow {
  readonly id: string;
  readonly type: string;
  readonly active: boolean;
  /** The scope itself and every scope above it. */
  readonly ancestors: ReadonlySet<string>;
}

/** Scopes of the organization with their ancestors; ids of other organizations are left out. */
export async function loadScopes(
  tx: DbTransaction,
  organizationId: string,
  ids: readonly string[],
): Promise<Map<string, ScopeRow>> {
  const wanted = [...new Set(ids)].filter((id) => UUID.test(id));
  if (!wanted.length) return new Map();
  const rows = await tx
    .select({
      id: scope.id,
      type: scope.type,
      active: scope.active,
      ancestorId: scopeHierarchy.ancestorId,
    })
    .from(scope)
    .innerJoin(scopeHierarchy, eq(scopeHierarchy.descendantId, scope.id))
    .where(and(eq(scope.organizationId, organizationId), inArray(scope.id, wanted)));
  const out = new Map<
    string,
    { id: string; type: string; active: boolean; ancestors: Set<string> }
  >();
  for (const r of rows) {
    const row = out.get(r.id) ?? { id: r.id, type: r.type, active: r.active, ancestors: new Set() };
    row.ancestors.add(r.ancestorId);
    out.set(r.id, row);
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Platform's `core.authorizer`. */
export function platformAuthorizer(identity: IdentityProvider): Authorizer {
  return {
    async check(request) {
      const { actor, permission, organizationId, tx } = request;
      const principal = principalOf(actor);
      if (!principal) return true; // the system actor
      if (SYSTEM_PERMISSIONS.has(permission) || !organizationId) return false;
      const access = await effectiveAccess(tx, identity, organizationId, principal);
      if (!access.member) return false;
      if (SELF_PERMISSIONS.has(permission)) return true;
      // An organization-wide service: no scoped grant counts, whatever scopes the call names.
      if (request.organizationWide === true) return holdsEverywhere(access, permission);
      if (request.scopes.length === 0) return holdsAnywhere(access, permission);
      // Every named scope must be the organization's, of the named type, and covered by a grant
      // there or above. A foreign or unknown scope answers NOT_FOUND, so its id is not confirmed.
      const scopes = await loadScopes(
        tx,
        organizationId,
        request.scopes.map((s) => s.id),
      );
      for (const named of request.scopes) {
        const row = scopes.get(named.id);
        if (!row || row.type !== named.type) {
          throw new NotFound({ entity: 'platform.scope', id: named.id });
        }
        if (!holdsAt(access, permission, row.ancestors)) return false;
      }
      return true;
    },
  };
}

/** The caller's access, for services that check more than the entry permission. */
export async function accessOf(
  ctx: ServiceContext,
  identity: IdentityProvider,
): Promise<EffectiveAccess | 'system'> {
  const principal = principalOf(ctx.actor);
  if (!principal) return 'system';
  return effectiveAccess(ctx.tx, identity, ctx.organizationId, principal);
}

/** Platform's identity provider, or undefined when platform is not installed. */
export function identityOf(ctx: ServiceContext): IdentityProvider | undefined {
  return ctx.extensions(identityPoint)[0];
}

/**
 * Checks a scoped entity's real scope inside a service: the scope must be the
 * organization's and active, and the actor must hold `permission` there or above. The
 * permission check is skipped for internal calls and the system actor, whose entry call was
 * authorized already. Without platform installed it does nothing: the host's authorizer
 * decides everything.
 */
export async function requireScope(
  ctx: ServiceContext,
  permission: string,
  scopeId: string,
): Promise<void> {
  const identity = identityOf(ctx);
  if (!identity) return;
  const row = (await loadScopes(ctx.tx, ctx.organizationId, [scopeId])).get(scopeId);
  if (!row) throw new PlatformScopeNotFound({ scopeId });
  if (!row.active) throw new PlatformScopeInactive({ scopeId });
  if (ctx.internal) return;
  const access = await accessOf(ctx, identity);
  if (access === 'system' || holdsAt(access, permission, row.ancestors)) return;
  throw new Forbidden({ permission, service: ctx.service });
}

/**
 * The scopes where the actor holds `permission`, descendants included, or `'all'` when they
 * hold it organization-wide, for filtering lists. `'all'` for internal calls,
 * the system actor, and when platform is not installed.
 */
export async function reachableScopes(
  ctx: ServiceContext,
  permission: string,
): Promise<'all' | ReadonlySet<string>> {
  const identity = identityOf(ctx);
  if (!identity || ctx.internal) return 'all';
  const access = await accessOf(ctx, identity);
  if (access === 'system' || holdsEverywhere(access, permission)) return 'all';
  const roots = access.scoped
    .filter((s) => coveredBy(s.permissions, permission))
    .map((s) => s.scopeId);
  if (!roots.length) return new Set();
  const rows = await ctx.tx
    .select({ id: scopeHierarchy.descendantId })
    .from(scopeHierarchy)
    .where(
      and(
        eq(scopeHierarchy.organizationId, ctx.organizationId),
        inArray(scopeHierarchy.ancestorId, roots),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/**
 * No escalation: a non-owner may hand out only permissions they hold organization-wide, or, for
 * a grant at a scope, at that scope or above (`ancestors`). Returns the permissions they lack.
 */
export async function missingPermissions(
  ctx: ServiceContext,
  identity: IdentityProvider,
  permissions: readonly string[],
  ancestors?: ReadonlySet<string>,
): Promise<string[]> {
  const access = await accessOf(ctx, identity);
  if (access === 'system' || access.owner) return [];
  return expand(permissions, ctx.permissionCatalogue()).filter((p) =>
    ancestors ? !holdsAt(access, p, ancestors) : !holdsEverywhere(access, p),
  );
}

/** Refuses with `PLATFORM_GRANT_ESCALATION` when the caller lacks any of `permissions` there. */
export async function requireNoEscalation(
  ctx: ServiceContext,
  identity: IdentityProvider,
  permissions: readonly string[],
  ancestors?: ReadonlySet<string>,
): Promise<void> {
  const lacking = await missingPermissions(ctx, identity, permissions, ancestors);
  if (lacking.length) throw new PlatformGrantEscalation({ permissions: lacking });
}

/**
 * Refuses with `FORBIDDEN` unless the caller holds `permission` where a grant is: organization-wide
 * for an organization-wide grant (`ancestors` undefined), else at the grant's scope or above.
 */
export async function requireHeldFor(
  ctx: ServiceContext,
  identity: IdentityProvider,
  permission: string,
  ancestors: ReadonlySet<string> | undefined,
): Promise<void> {
  const access = await accessOf(ctx, identity);
  if (access === 'system') return;
  const held = ancestors
    ? holdsAt(access, permission, ancestors)
    : holdsEverywhere(access, permission);
  if (!held) throw new Forbidden({ permission, service: ctx.service });
}
