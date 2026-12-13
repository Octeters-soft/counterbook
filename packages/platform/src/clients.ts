// SPDX-License-Identifier: MIT
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Conflict, dateInput, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  accessOf,
  clientMayHold,
  expand,
  holdsAt,
  holdsEverywhere,
  identityOf,
  loadScopes,
} from './access.js';
import { apiClientChanged, PlatformClientNotFound, PlatformGrantEscalation } from './model.js';
import { apiClient, role, roleAssignment } from './schema.js';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/**
 * `cbk_<prefix>_<secret>`. `oc_` is the form 0.1 and 0.2 issued; it is still accepted, and goes
 * away in 1.0. Only the prefix and the secret's hash are stored, so both forms find the same row.
 */
const KEY = /^(?:cbk|oc)_([a-z2-7]{12})_([A-Za-z0-9_-]{43})$/;

/** A fresh key `cbk_<prefix>_<secret>`. */
function newKey(): { key: string; prefix: string; hash: string } {
  const prefix = [...randomBytes(12)].map((b) => BASE32[b % 32]).join('');
  const secret = randomBytes(32).toString('base64url');
  return { key: `cbk_${prefix}_${secret}`, prefix, hash: hashSecret(secret) };
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** The prefix and secret of a well-formed key, or null. */
export function parseApiKey(key: string): { prefix: string; secret: string } | null {
  const m = KEY.exec(key);
  return m ? { prefix: m[1] as string, secret: m[2] as string } : null;
}

export const ApiClientOutput = z.object({
  id: z.string(),
  name: z.string(),
  /** Public part of the key, to recognise it in lists and logs. */
  keyPrefix: z.string(),
  expiresAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
  rotatedAt: z.date().nullable(),
  createdAt: z.date(),
});
export type ApiClient = z.output<typeof ApiClientOutput>;

type ClientRow = typeof apiClient.$inferSelect;

function present(row: ClientRow): ApiClient {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    rotatedAt: row.rotatedAt,
    createdAt: row.createdAt,
  };
}

/**
 * A rotated key carries every grant of the client, so the caller must hold what those grants give,
 * each at its grant's scope or above: the rule `grant` applies. Permissions a client never holds
 * are left out; the key could not use them either.
 */
async function requireHoldsClientGrants(ctx: ServiceContext, clientId: string): Promise<void> {
  const identity = identityOf(ctx);
  if (!identity) return;
  const access = await accessOf(ctx, identity);
  if (access === 'system' || access.owner) return;
  const grants = await ctx.tx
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
        eq(roleAssignment.organizationId, ctx.organizationId),
        eq(roleAssignment.clientId, clientId),
      ),
    );
  const scopeIds = grants.flatMap((g) => (g.scopeId ? [g.scopeId] : []));
  const scopes = await loadScopes(ctx.tx, ctx.organizationId, scopeIds);
  const catalogue = ctx.permissionCatalogue();
  const lacking = new Set<string>();
  for (const g of grants) {
    const ancestors = g.scopeId ? (scopes.get(g.scopeId)?.ancestors ?? new Set([g.scopeId])) : null;
    for (const p of expand(g.permissions, catalogue)) {
      if (!clientMayHold(p)) continue;
      const held = ancestors ? holdsAt(access, p, ancestors) : holdsEverywhere(access, p);
      if (!held) lacking.add(p);
    }
  }
  if (lacking.size) throw new PlatformGrantEscalation({ permissions: [...lacking].sort() });
}

async function load(ctx: ServiceContext, clientId: string): Promise<ClientRow> {
  const [row] = await ctx.tx
    .select()
    .from(apiClient)
    .where(and(eq(apiClient.organizationId, ctx.organizationId), eq(apiClient.id, clientId)))
    .for('update');
  if (!row) throw new PlatformClientNotFound({ clientId });
  return row;
}

export const clientServices = {
  /** A new API client and its key. The key is returned here once and never again. */
  createApiClient: defineService({
    input: z.object({
      id: z.uuid().optional(),
      name: z.string().trim().min(1).max(200),
      expiresAt: dateInput().optional(),
    }),
    output: z.object({ client: ApiClientOutput, key: z.string().nullable() }),
    permission: 'platform.client.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      if (input.id) {
        // A retry returns the client without its key: the key is never shown twice.
        const [done] = await ctx.tx.select().from(apiClient).where(eq(apiClient.id, input.id));
        if (done) {
          const same =
            done.organizationId === ctx.organizationId &&
            done.name === input.name &&
            (done.expiresAt?.getTime() ?? null) === (input.expiresAt?.getTime() ?? null);
          if (!same) throw new Conflict({ reason: 'api client id' });
          return { client: present(done), key: null };
        }
      }
      const { key, prefix, hash } = newKey();
      const [row] = await ctx.tx
        .insert(apiClient)
        .values({
          id: input.id ?? uuidv7(),
          organizationId: ctx.organizationId,
          name: input.name,
          keyPrefix: prefix,
          keyHash: hash,
          expiresAt: input.expiresAt ?? null,
          createdBy: ctx.actor,
        })
        .returning();
      if (!row) throw new Error('unreachable: insert returned no row');
      await ctx.audit({
        action: 'platform.apiClient.created',
        entity: { type: 'platform.apiClient', id: row.id },
        data: { name: row.name, keyPrefix: prefix, expiresAt: row.expiresAt },
      });
      await ctx.emit(apiClientChanged, { clientId: row.id, change: 'created' });
      return { client: present(row), key };
    },
  }),

  /** A new secret for the client; the old one stops working at once. */
  rotateApiKey: defineService({
    input: z.object({ clientId: z.uuid() }),
    output: z.object({ client: ApiClientOutput, key: z.string() }),
    permission: 'platform.client.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const row = await load(ctx, input.clientId);
      if (row.revokedAt) throw new Conflict({ reason: 'api client revoked' });
      await requireHoldsClientGrants(ctx, row.id);
      const { key, prefix, hash } = newKey();
      const [updated] = await ctx.tx
        .update(apiClient)
        .set({ keyPrefix: prefix, keyHash: hash, rotatedAt: new Date() })
        .where(eq(apiClient.id, row.id))
        .returning();
      if (!updated) throw new Error('unreachable: update returned no row');
      await ctx.audit({
        action: 'platform.apiClient.rotated',
        entity: { type: 'platform.apiClient', id: row.id },
        data: { from: row.keyPrefix, to: prefix },
      });
      await ctx.emit(apiClientChanged, { clientId: row.id, change: 'rotated' });
      return { client: present(updated), key };
    },
  }),

  /** Stops the client's key. Idempotent; its grants stay for the record and count for nothing. */
  revokeApiClient: defineService({
    input: z.object({ clientId: z.uuid() }),
    output: ApiClientOutput,
    permission: 'platform.client.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const row = await load(ctx, input.clientId);
      if (row.revokedAt) return present(row);
      const [updated] = await ctx.tx
        .update(apiClient)
        .set({ revokedAt: new Date() })
        .where(eq(apiClient.id, row.id))
        .returning();
      if (!updated) throw new Error('unreachable: update returned no row');
      await ctx.audit({
        action: 'platform.apiClient.revoked',
        entity: { type: 'platform.apiClient', id: row.id },
      });
      await ctx.emit(apiClientChanged, { clientId: row.id, change: 'revoked' });
      return present(updated);
    },
  }),

  listApiClients: defineService({
    input: z.object({ includeRevoked: z.boolean().default(false) }),
    output: z.array(ApiClientOutput),
    permission: 'platform.client.manage',
    kind: 'query',
    organizationWide: true,
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(apiClient)
        .where(
          and(
            eq(apiClient.organizationId, ctx.organizationId),
            input.includeRevoked ? undefined : isNull(apiClient.revokedAt),
          ),
        )
        .orderBy(apiClient.name, apiClient.id);
      return rows.map(present);
    },
  }),

  /**
   * The client a key belongs to, for the HTTP resolver: null when the key is malformed,
   * unknown, revoked or expired. System actor only; needs no organization (the key names it).
   */
  verifyApiKey: defineService({
    input: z.object({ key: z.string().max(200) }),
    output: z.object({ clientId: z.string(), organizationId: z.string() }).nullable(),
    permission: 'platform.client.verify',
    kind: 'query',
    scope: 'global',
    async handler(input, ctx) {
      const parsed = parseApiKey(input.key);
      if (!parsed) return null;
      const [row] = await ctx.tx
        .select()
        .from(apiClient)
        .where(eq(apiClient.keyPrefix, parsed.prefix));
      if (!row) return null;
      const given = Buffer.from(hashSecret(parsed.secret), 'hex');
      const stored = Buffer.from(row.keyHash, 'hex');
      if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
      if (row.revokedAt) return null;
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
      return { clientId: row.id, organizationId: row.organizationId };
    },
  }),
};
