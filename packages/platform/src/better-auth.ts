// SPDX-License-Identifier: MIT
import type { BetterAuthLike, CallContext } from '@counterbook/core';
import { and, eq } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { ORGANIZATION_HEADER, parseScopes, SCOPE_HEADER } from './identity.js';
import type { IdentityProvider } from './model.js';

/** better-auth's role that holds every counterbook permission. */
export const BETTER_AUTH_OWNER_ROLE = 'owner';

/**
 * better-auth's `member` table as the host's Drizzle schema declares it (better-auth's CLI
 * generates it). counterbook reads only these three columns, so it follows the host's naming.
 */
export type BetterAuthMemberTable = PgTable & {
  readonly organizationId: PgColumn;
  readonly userId: PgColumn;
  readonly role: PgColumn;
};

export interface BetterAuthIdentityOptions {
  /** The better-auth instance; only `auth.api.getSession` is used. */
  readonly auth: BetterAuthLike;
  /** better-auth's `member` table, as a Drizzle table object. */
  readonly memberTable: BetterAuthMemberTable;
  /**
   * better-auth member roles mapped to counterbook role keys, held organization-wide. A key with
   * no role in the organization grants nothing. `owner` needs no entry: it holds everything.
   */
  readonly roleMap?: Readonly<Record<string, string | readonly string[]>>;
}

/** better-auth keeps several roles in one column, separated by commas. */
export function splitRoles(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
}

/**
 * The better-auth pathway: sessions, organizations and members are
 * better-auth's. Membership is read from its `member` table in the call's own transaction.
 */
export function betterAuthIdentity(options: BetterAuthIdentityOptions): IdentityProvider {
  const { auth, memberTable, roleMap = {} } = options;
  for (const column of ['organizationId', 'userId', 'role'] as const) {
    const value = (memberTable as unknown as Record<string, unknown>)[column];
    if (!value || typeof value !== 'object' || !('name' in value)) {
      throw new Error(
        `betterAuthIdentity: memberTable has no '${column}' column. Pass better-auth's member table from your Drizzle schema.`,
      );
    }
  }
  const mapped = (roles: readonly string[]): string[] => [
    ...new Set(
      roles.flatMap((r) => {
        const to = Object.hasOwn(roleMap, r) ? roleMap[r] : undefined;
        return to === undefined ? [] : typeof to === 'string' ? [to] : [...to];
      }),
    ),
  ];

  return {
    id: 'better-auth',
    async resolveCallContext(request): Promise<CallContext | null> {
      const found = await auth.api.getSession({ headers: request.headers });
      if (!found) return null;
      // The header wins so one session can work in several organizations; the Authorizer still
      // checks membership, so it cannot reach a foreign one.
      const organizationId =
        request.headers.get(ORGANIZATION_HEADER) ?? found.session.activeOrganizationId ?? null;
      return {
        actor: { type: 'user', userId: found.user.id, sessionId: found.session.id },
        ...(organizationId ? { organizationId } : {}),
        scopes: parseScopes(request.headers.get(SCOPE_HEADER)),
      };
    },
    async membership(tx, organizationId, userId) {
      const rows = (await tx
        .select({ role: memberTable.role })
        .from(memberTable)
        .where(
          and(eq(memberTable.organizationId, organizationId), eq(memberTable.userId, userId)),
        )) as { role: unknown }[];
      if (rows.length === 0) return { member: false, owner: false, roles: [] };
      const roles = rows.flatMap((r) => splitRoles(r.role));
      return {
        member: true,
        owner: roles.includes(BETTER_AUTH_OWNER_ROLE),
        roles: mapped(roles),
      };
    },
    async membersWithRole(tx, organizationId, roleKey) {
      const rows = await everyMember(tx, organizationId);
      return rows.filter((r) => mapped(r.roles).includes(roleKey)).map((r) => r.userId);
    },
    async owners(tx, organizationId) {
      const rows = await everyMember(tx, organizationId);
      return rows.filter((r) => r.roles.includes(BETTER_AUTH_OWNER_ROLE)).map((r) => r.userId);
    },
  };

  async function everyMember(
    tx: Parameters<IdentityProvider['membership']>[0],
    organizationId: string,
  ): Promise<{ userId: string; roles: string[] }[]> {
    const rows = (await tx
      .select({ userId: memberTable.userId, role: memberTable.role })
      .from(memberTable)
      .where(eq(memberTable.organizationId, organizationId))) as {
      userId: unknown;
      role: unknown;
    }[];
    const byUser = new Map<string, string[]>();
    for (const row of rows) {
      if (typeof row.userId !== 'string') continue;
      byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), ...splitRoles(row.role)]);
    }
    return [...byUser].map(([userId, roles]) => ({ userId, roles }));
  }
}

/** The part of a core this module needs: platform's `pruneGrants` service. */
export interface PruningCore {
  readonly api: {
    readonly platform: {
      pruneGrants(input: { userId?: string }, ctx: CallContext): Promise<unknown>;
    };
  };
}

/**
 * Hooks to spread into better-auth's `organization({ organizationHooks })`: removing a member
 * deletes their counterbook grants at once. Housekeeping only: a non-member's grants never count.
 * better-auth is created before the core (the identity needs it), so pass a function that
 * returns the core when the hook runs.
 */
export function counterbookOrganizationHooks(core: PruningCore | (() => PruningCore)) {
  return {
    async afterRemoveMember(data: {
      member: { userId: string; organizationId: string };
    }): Promise<void> {
      const target = typeof core === 'function' ? core() : core;
      await target.api.platform.pruneGrants(
        { userId: data.member.userId },
        {
          actor: { type: 'system', reason: 'better-auth.afterRemoveMember' },
          organizationId: data.member.organizationId,
        },
      );
    },
  };
}
