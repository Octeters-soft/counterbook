// SPDX-License-Identifier: MIT
import type { CallContext, ScopeRef } from '@counterbook/core';
import { and, eq } from 'drizzle-orm';
import type { IdentityProvider } from './model.js';
import { organizationMember } from './schema.js';

/** Header naming the organization of a call; membership is still checked. */
export const ORGANIZATION_HEADER = 'x-counterbook-organization';
/** Header naming the scopes of a call: `branch:<id>,project:<id>`. */
export const SCOPE_HEADER = 'x-counterbook-scope';

/** Parses the scope header; malformed entries are dropped. */
export function parseScopes(value: string | null): ScopeRef[] {
  if (!value) return [];
  const out: ScopeRef[] = [];
  for (const part of value.split(',')) {
    const at = part.indexOf(':');
    const type = part.slice(0, at).trim();
    const id = part.slice(at + 1).trim();
    if (at > 0 && type && id) out.push({ type, id });
  }
  return out;
}

export interface ResolvedUser {
  readonly userId: string;
  /** Wins over the organization header when given. */
  readonly organizationId?: string;
  readonly sessionId?: string;
}

export interface SimpleIdentityOptions {
  /**
   * Who sent the request, from the host's own login: a verified JWT, a session cookie, a
   * trusted proxy header. Return null when there is no user (the call fails with 401).
   */
  resolveUser(request: Request): Promise<ResolvedUser | null>;
}

/**
 * The simple pathway: the host says who the user is, and platform keeps the
 * organization's members in `oc_platform.organization_member`.
 */
export function simpleIdentity(options: SimpleIdentityOptions): IdentityProvider {
  return {
    id: 'simple',
    async resolveCallContext(request): Promise<CallContext | null> {
      const user = await options.resolveUser(request);
      if (!user) return null;
      const organizationId = user.organizationId ?? request.headers.get(ORGANIZATION_HEADER);
      return {
        actor: {
          type: 'user',
          userId: user.userId,
          ...(user.sessionId ? { sessionId: user.sessionId } : {}),
        },
        ...(organizationId ? { organizationId } : {}),
        scopes: parseScopes(request.headers.get(SCOPE_HEADER)),
      };
    },
    async membership(tx, organizationId, userId) {
      const [row] = await tx
        .select({ owner: organizationMember.isOwner })
        .from(organizationMember)
        .where(
          and(
            eq(organizationMember.organizationId, organizationId),
            eq(organizationMember.userId, userId),
          ),
        );
      return { member: row !== undefined, owner: row?.owner ?? false, roles: [] };
    },
    membersWithRole: () => Promise.resolve([]),
    async owners(tx, organizationId) {
      const rows = await tx
        .select({ userId: organizationMember.userId })
        .from(organizationMember)
        .where(
          and(
            eq(organizationMember.organizationId, organizationId),
            eq(organizationMember.isOwner, true),
          ),
        );
      return rows.map((r) => r.userId);
    },
  };
}
