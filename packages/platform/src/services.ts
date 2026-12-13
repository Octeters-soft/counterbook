// SPDX-License-Identifier: MIT
import { Conflict, defineService, Forbidden, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, count, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  accessOf,
  activeClient,
  clientMayHold,
  coveredBy,
  expand,
  holdsEverywhere,
  loadScopes,
  reachableScopes,
  requireHeldFor,
  requireNoEscalation as noEscalation,
  unknownPermissions,
} from './access.js';
import {
  accessChanged,
  memberAdded,
  memberRemoved,
  ownershipTransferred,
  PlatformClientNotFound,
  PlatformMemberInvalid,
  PlatformMembersExternal,
  PlatformNotMember,
  PlatformPermissionUnknown,
  PlatformRoleInUse,
  PlatformRoleNotFound,
  PlatformScopeInactive,
  PlatformScopeNotFound,
  roleTemplatesPoint,
} from './model.js';
import type { IdentityProvider } from './model.js';
import { organizationMember, role, roleAssignment } from './schema.js';

const UserId = z.string().trim().min(1).max(255);
const RoleKey = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,63}$/, 'Lowercase letters, digits and dashes, starting with a letter');
const Permissions = z.array(z.string().min(1).max(200)).max(500);

export const MemberOutput = z.object({ userId: z.string(), owner: z.boolean() });
export const RoleOutput = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  permissions: z.array(z.string()),
  /** Permissions no installed plugin declares any more; they are ignored when checking. */
  unknown: z.array(z.string()),
});
export type Role = z.output<typeof RoleOutput>;
export const GrantOutput = z.object({
  id: z.string(),
  /** The member holding the grant, or null for an API client's. */
  userId: z.string().nullable(),
  clientId: z.string().nullable(),
  roleId: z.string(),
  roleKey: z.string(),
  scopeId: z.string().nullable(),
});
export type Grant = z.output<typeof GrantOutput>;

type RoleRow = typeof role.$inferSelect;

function presentRole(ctx: ServiceContext, row: RoleRow): Role {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    permissions: row.permissions,
    unknown: unknownPermissions(row.permissions, ctx.permissionCatalogue()),
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

function requireKnown(ctx: ServiceContext, permissions: readonly string[]): void {
  const unknown = unknownPermissions(permissions, ctx.permissionCatalogue());
  if (unknown.length) throw new PlatformPermissionUnknown({ permissions: unknown });
}

async function loadRole(ctx: ServiceContext, roleId: string, lock = false): Promise<RoleRow> {
  const q = ctx.tx
    .select()
    .from(role)
    .where(and(eq(role.organizationId, ctx.organizationId), eq(role.id, roleId)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new PlatformRoleNotFound({ role: roleId });
  return row;
}

export function platformServices(identity: IdentityProvider) {
  /** Members are platform's to manage only in the simple pathway. */
  function requireSimple(): void {
    if (identity.id !== 'simple') throw new PlatformMembersExternal({ identity: identity.id });
  }

  const requireNoEscalation = (
    ctx: ServiceContext,
    permissions: readonly string[],
    ancestors?: ReadonlySet<string>,
  ) => noEscalation(ctx, identity, permissions, ancestors);

  /** The scope's ancestors (itself included), or undefined for organization-wide. */
  async function ancestorsOf(
    ctx: ServiceContext,
    scopeId: string | null,
  ): Promise<ReadonlySet<string> | undefined> {
    if (!scopeId) return undefined;
    const target = (await loadScopes(ctx.tx, ctx.organizationId, [scopeId])).get(scopeId);
    if (!target) throw new PlatformScopeNotFound({ scopeId });
    return target.ancestors;
  }

  async function requireMember(ctx: ServiceContext, userId: string): Promise<boolean> {
    const m = await identity.membership(ctx.tx, ctx.organizationId, userId);
    if (!m.member) throw new PlatformNotMember({ userId });
    return m.owner;
  }

  return {
    createOrganization: defineService({
      input: z.object({ ownerUserId: UserId }),
      output: MemberOutput,
      permission: 'platform.organization.create',
      kind: 'mutation',
      async handler(input, ctx) {
        requireSimple();
        const [owner] = await ctx.tx
          .select()
          .from(organizationMember)
          .where(
            and(
              eq(organizationMember.organizationId, ctx.organizationId),
              eq(organizationMember.isOwner, true),
            ),
          );
        if (owner) {
          if (owner.userId !== input.ownerUserId) throw new Conflict({ reason: 'owner' });
          return { userId: owner.userId, owner: true };
        }
        await ctx.tx
          .insert(organizationMember)
          .values({
            organizationId: ctx.organizationId,
            userId: input.ownerUserId,
            isOwner: true,
            createdBy: ctx.actor,
          })
          .onConflictDoUpdate({
            target: [organizationMember.organizationId, organizationMember.userId],
            set: { isOwner: true },
          });
        await ctx.audit({
          action: 'platform.organization.created',
          entity: { type: 'platform.member', id: input.ownerUserId },
        });
        await ctx.emit(memberAdded, { userId: input.ownerUserId, owner: true });
        return { userId: input.ownerUserId, owner: true };
      },
    }),

    addMember: defineService({
      input: z.object({ userId: UserId }),
      output: MemberOutput,
      permission: 'platform.member.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        requireSimple();
        const [done] = await ctx.tx
          .select()
          .from(organizationMember)
          .where(
            and(
              eq(organizationMember.organizationId, ctx.organizationId),
              eq(organizationMember.userId, input.userId),
            ),
          );
        if (done) return { userId: done.userId, owner: done.isOwner };
        await ctx.tx.insert(organizationMember).values({
          organizationId: ctx.organizationId,
          userId: input.userId,
          createdBy: ctx.actor,
        });
        await ctx.audit({
          action: 'platform.member.added',
          entity: { type: 'platform.member', id: input.userId },
        });
        await ctx.emit(memberAdded, { userId: input.userId, owner: false });
        return { userId: input.userId, owner: false };
      },
    }),

    removeMember: defineService({
      input: z.object({ userId: UserId }),
      output: z.object({ userId: z.string(), grants: z.number().int() }),
      permission: 'platform.member.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        requireSimple();
        const [row] = await ctx.tx
          .select()
          .from(organizationMember)
          .where(
            and(
              eq(organizationMember.organizationId, ctx.organizationId),
              eq(organizationMember.userId, input.userId),
            ),
          )
          .for('update');
        if (!row) throw new PlatformNotMember({ userId: input.userId });
        if (row.isOwner) throw new PlatformMemberInvalid({ userId: input.userId, reason: 'owner' });
        const removed = await ctx.tx
          .delete(roleAssignment)
          .where(
            and(
              eq(roleAssignment.organizationId, ctx.organizationId),
              eq(roleAssignment.userId, input.userId),
            ),
          )
          .returning({ id: roleAssignment.id });
        await ctx.tx
          .delete(organizationMember)
          .where(
            and(
              eq(organizationMember.organizationId, ctx.organizationId),
              eq(organizationMember.userId, input.userId),
            ),
          );
        await ctx.audit({
          action: 'platform.member.removed',
          entity: { type: 'platform.member', id: input.userId },
          data: { grants: removed.length },
        });
        await ctx.emit(memberRemoved, { userId: input.userId, grants: removed.length });
        return { userId: input.userId, grants: removed.length };
      },
    }),

    transferOwnership: defineService({
      input: z.object({ userId: UserId }),
      output: MemberOutput,
      permission: 'platform.member.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        requireSimple();
        const rows = await ctx.tx
          .select()
          .from(organizationMember)
          .where(eq(organizationMember.organizationId, ctx.organizationId))
          .for('update');
        const owner = rows.find((r) => r.isOwner);
        const target = rows.find((r) => r.userId === input.userId);
        if (!target) throw new PlatformNotMember({ userId: input.userId });
        if (target.isOwner) return { userId: target.userId, owner: true };
        // Only the owner hands ownership on; the system actor may repair an organization.
        const actorIsOwner = ctx.actor.type === 'user' && ctx.actor.userId === owner?.userId;
        if (!actorIsOwner && ctx.actor.type !== 'system') {
          throw new Forbidden({ permission: 'platform.member.manage', service: ctx.service });
        }
        if (owner) {
          await ctx.tx
            .update(organizationMember)
            .set({ isOwner: false })
            .where(
              and(
                eq(organizationMember.organizationId, ctx.organizationId),
                eq(organizationMember.userId, owner.userId),
              ),
            );
        }
        await ctx.tx
          .update(organizationMember)
          .set({ isOwner: true })
          .where(
            and(
              eq(organizationMember.organizationId, ctx.organizationId),
              eq(organizationMember.userId, input.userId),
            ),
          );
        await ctx.audit({
          action: 'platform.member.ownershipTransferred',
          entity: { type: 'platform.member', id: input.userId },
          data: { from: owner?.userId ?? null },
        });
        await ctx.emit(ownershipTransferred, { from: owner?.userId ?? '', to: input.userId });
        return { userId: input.userId, owner: true };
      },
    }),

    listMembers: defineService({
      input: z.object({}),
      output: z.array(MemberOutput),
      permission: 'platform.access.read',
      kind: 'query',
      async handler(_input, ctx) {
        requireSimple();
        return ctx.tx
          .select({ userId: organizationMember.userId, owner: organizationMember.isOwner })
          .from(organizationMember)
          .where(eq(organizationMember.organizationId, ctx.organizationId))
          .orderBy(organizationMember.userId);
      },
    }),

    listPermissions: defineService({
      input: z.object({}),
      output: z.array(
        z.object({ id: z.string(), description: z.string().optional(), pluginId: z.string() }),
      ),
      permission: 'platform.access.read',
      kind: 'query',
      handler: (_input, ctx) => Promise.resolve([...ctx.permissionCatalogue()]),
    }),

    createRole: defineService({
      input: z.object({
        id: z.uuid().optional(),
        key: RoleKey,
        name: z.string().trim().min(1).max(200),
        description: z.string().max(2000).optional(),
        permissions: Permissions,
      }),
      output: RoleOutput,
      permission: 'platform.role.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        requireKnown(ctx, input.permissions);
        const [byKey] = await ctx.tx
          .select()
          .from(role)
          .where(and(eq(role.organizationId, ctx.organizationId), eq(role.key, input.key)));
        if (input.id) {
          // A retry with the same id and content returns the role.
          const [done] = await ctx.tx.select().from(role).where(eq(role.id, input.id));
          if (done) {
            const same =
              done.organizationId === ctx.organizationId &&
              done.key === input.key &&
              done.name === input.name &&
              done.description === (input.description ?? null) &&
              sameSet(done.permissions, input.permissions);
            if (!same) throw new Conflict({ reason: 'role id' });
            return presentRole(ctx, done);
          }
        }
        if (byKey) throw new Conflict({ reason: 'role key' });
        const [row] = await ctx.tx
          .insert(role)
          .values({
            id: input.id ?? uuidv7(),
            organizationId: ctx.organizationId,
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            permissions: [...new Set(input.permissions)],
          })
          .returning();
        if (!row) throw new Error('unreachable: insert returned no row');
        await ctx.audit({
          action: 'platform.role.created',
          entity: { type: 'platform.role', id: row.id },
          data: { key: row.key, permissions: row.permissions },
        });
        return presentRole(ctx, row);
      },
    }),

    updateRole: defineService({
      input: z.object({
        roleId: z.uuid(),
        name: z.string().trim().min(1).max(200).optional(),
        description: z.string().max(2000).nullable().optional(),
        permissions: Permissions.optional(),
      }),
      output: RoleOutput,
      permission: 'platform.role.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        const row = await loadRole(ctx, input.roleId, true);
        const next = input.permissions ? [...new Set(input.permissions)] : row.permissions;
        if (input.permissions) {
          requireKnown(ctx, input.permissions);
          // Adding to a role hands the addition to everyone who holds it.
          const catalogue = ctx.permissionCatalogue();
          const before = new Set(expand(row.permissions, catalogue));
          await requireNoEscalation(
            ctx,
            expand(next, catalogue).filter((p) => !before.has(p)),
          );
        }
        const [updated] = await ctx.tx
          .update(role)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            permissions: next,
            updatedAt: new Date(),
          })
          .where(eq(role.id, row.id))
          .returning();
        if (!updated) throw new Error('unreachable: update returned no row');
        await ctx.audit({
          action: 'platform.role.updated',
          entity: { type: 'platform.role', id: row.id },
          data: { before: row.permissions, after: next },
        });
        if (!sameSet(row.permissions, next)) {
          await ctx.emit(accessChanged, { userId: null, roleId: row.id, change: 'roleUpdated' });
        }
        return presentRole(ctx, updated);
      },
    }),

    deleteRole: defineService({
      input: z.object({ roleId: z.uuid() }),
      output: z.object({ ok: z.literal(true) }),
      permission: 'platform.role.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        const row = await loadRole(ctx, input.roleId, true);
        const [used] = await ctx.tx
          .select({ n: count() })
          .from(roleAssignment)
          .where(
            and(
              eq(roleAssignment.organizationId, ctx.organizationId),
              eq(roleAssignment.roleId, row.id),
            ),
          );
        if (used && used.n > 0) throw new PlatformRoleInUse({ role: row.key, grants: used.n });
        await ctx.tx.delete(role).where(eq(role.id, row.id));
        await ctx.audit({
          action: 'platform.role.deleted',
          entity: { type: 'platform.role', id: row.id },
          data: { key: row.key },
        });
        await ctx.emit(accessChanged, { userId: null, roleId: row.id, change: 'roleDeleted' });
        return { ok: true as const };
      },
    }),

    listRoles: defineService({
      input: z.object({}),
      output: z.array(RoleOutput),
      permission: 'platform.access.read',
      kind: 'query',
      async handler(_input, ctx) {
        const rows = await ctx.tx
          .select()
          .from(role)
          .where(eq(role.organizationId, ctx.organizationId))
          .orderBy(role.key);
        return rows.map((r) => presentRole(ctx, r));
      },
    }),

    installRoleTemplates: defineService({
      input: z.object({ keys: z.array(RoleKey).min(1).max(100) }),
      output: z.array(RoleOutput),
      permission: 'platform.role.manage',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        const templates = new Map(ctx.extensions(roleTemplatesPoint).map((t) => [t.key, t]));
        const out: Role[] = [];
        for (const key of input.keys) {
          const template = templates.get(key);
          if (!template) throw new PlatformRoleNotFound({ role: key });
          requireKnown(ctx, template.permissions);
          const [existing] = await ctx.tx
            .select()
            .from(role)
            .where(and(eq(role.organizationId, ctx.organizationId), eq(role.key, key)));
          if (existing) {
            // Installing twice keeps the organization's edits.
            out.push(presentRole(ctx, existing));
            continue;
          }
          const [row] = await ctx.tx
            .insert(role)
            .values({
              id: uuidv7(),
              organizationId: ctx.organizationId,
              key,
              name: template.name,
              description: template.description ?? null,
              permissions: [...new Set(template.permissions)],
            })
            .returning();
          if (!row) throw new Error('unreachable: insert returned no row');
          await ctx.audit({
            action: 'platform.role.created',
            entity: { type: 'platform.role', id: row.id },
            data: { key, template: true, permissions: row.permissions },
          });
          out.push(presentRole(ctx, row));
        }
        return out;
      },
    }),

    grant: defineService({
      input: z
        .object({
          id: z.uuid().optional(),
          /** A member; or give `clientId` for an API client. */
          userId: UserId.optional(),
          clientId: z.uuid().optional(),
          roleId: z.uuid(),
          /** Grant at this scope and everything under it; omit for organization-wide. */
          scopeId: z.uuid().optional(),
        })
        .refine((v) => (v.userId === undefined) !== (v.clientId === undefined), {
          error: 'Give exactly one of userId and clientId',
          path: ['userId'],
        }),
      output: GrantOutput,
      permission: 'platform.grant.manage',
      kind: 'mutation',
      async handler(input, ctx) {
        const r = await loadRole(ctx, input.roleId);
        const userId = input.userId ?? null;
        const clientId = input.clientId ?? null;
        if (userId !== null) await requireMember(ctx, userId);
        if (clientId !== null && !(await activeClient(ctx.tx, ctx.organizationId, clientId))) {
          throw new PlatformClientNotFound({ clientId });
        }
        const scopeId = input.scopeId ?? null;
        let ancestors: ReadonlySet<string> | undefined;
        if (scopeId) {
          const target = (await loadScopes(ctx.tx, ctx.organizationId, [scopeId])).get(scopeId);
          if (!target) throw new PlatformScopeNotFound({ scopeId });
          if (!target.active) throw new PlatformScopeInactive({ scopeId });
          ancestors = target.ancestors;
        }
        // Grants are administered where they are: a branch admin grants only inside their branch.
        await requireHeldFor(ctx, identity, 'platform.grant.manage', ancestors);
        const [existing] = await ctx.tx
          .select()
          .from(roleAssignment)
          .where(
            and(
              eq(roleAssignment.organizationId, ctx.organizationId),
              userId !== null
                ? eq(roleAssignment.userId, userId)
                : eq(roleAssignment.clientId, clientId ?? ''),
              eq(roleAssignment.roleId, r.id),
              scopeId ? eq(roleAssignment.scopeId, scopeId) : isNull(roleAssignment.scopeId),
            ),
          );
        if (input.id) {
          // The same id for another holder, role, scope or organization is a conflict.
          const [done] = await ctx.tx
            .select()
            .from(roleAssignment)
            .where(eq(roleAssignment.id, input.id));
          if (done && done.id !== existing?.id) throw new Conflict({ reason: 'grant id' });
        }
        // Granting a role the user already holds there returns that roleAssignment.
        if (existing) return { ...existing, roleKey: r.key };
        await requireNoEscalation(ctx, r.permissions, ancestors);
        const row = {
          id: input.id ?? uuidv7(),
          organizationId: ctx.organizationId,
          userId,
          clientId,
          roleId: r.id,
          scopeId,
          createdBy: ctx.actor,
        };
        await ctx.tx.insert(roleAssignment).values(row);
        await ctx.audit({
          action: 'platform.grant.created',
          entity: { type: 'platform.grant', id: row.id },
          data: { userId, clientId, role: r.key, scopeId },
        });
        await ctx.emit(accessChanged, { userId, clientId, roleId: r.id, change: 'granted' });
        return {
          id: row.id,
          userId,
          clientId,
          roleId: row.roleId,
          roleKey: r.key,
          scopeId,
        };
      },
    }),

    revoke: defineService({
      input: z.object({ grantId: z.uuid() }),
      output: z.object({ ok: z.literal(true) }),
      permission: 'platform.grant.manage',
      kind: 'mutation',
      async handler(input, ctx) {
        const where = and(
          eq(roleAssignment.organizationId, ctx.organizationId),
          eq(roleAssignment.id, input.grantId),
        );
        const [held] = await ctx.tx.select().from(roleAssignment).where(where).for('update');
        // Revoking twice is a no-op, so a retried revoke succeeds.
        if (!held) return { ok: true as const };
        // Only where the grant is; revoking needs no hold on the role, it only takes access away.
        await requireHeldFor(
          ctx,
          identity,
          'platform.grant.manage',
          await ancestorsOf(ctx, held.scopeId),
        );
        const [row] = await ctx.tx.delete(roleAssignment).where(where).returning();
        if (row) {
          await ctx.audit({
            action: 'platform.grant.revoked',
            entity: { type: 'platform.grant', id: row.id },
            data: { userId: row.userId, clientId: row.clientId, roleId: row.roleId },
          });
          await ctx.emit(accessChanged, {
            userId: row.userId,
            clientId: row.clientId,
            roleId: row.roleId,
            change: 'revoked',
          });
        }
        return { ok: true as const };
      },
    }),

    /**
     * Deletes the grants of users who are no longer members: for a schedule, or
     * better-auth's `afterRemoveMember` hook. Housekeeping: a non-member's grants never count.
     */
    pruneGrants: defineService({
      input: z.object({ userId: UserId.optional() }),
      output: z.object({ users: z.array(z.string()), grants: z.number().int() }),
      permission: 'platform.grant.prune',
      kind: 'mutation',
      async handler(input, ctx) {
        const holders = await ctx.tx
          .selectDistinct({ userId: roleAssignment.userId })
          .from(roleAssignment)
          .where(
            and(
              eq(roleAssignment.organizationId, ctx.organizationId),
              isNotNull(roleAssignment.userId),
              input.userId ? eq(roleAssignment.userId, input.userId) : undefined,
            ),
          )
          .orderBy(roleAssignment.userId);
        const users: string[] = [];
        let grants = 0;
        for (const { userId } of holders) {
          if (userId === null) continue;
          const m = await identity.membership(ctx.tx, ctx.organizationId, userId);
          if (m.member) continue;
          const removed = await ctx.tx
            .delete(roleAssignment)
            .where(
              and(
                eq(roleAssignment.organizationId, ctx.organizationId),
                eq(roleAssignment.userId, userId),
              ),
            )
            .returning({ id: roleAssignment.id });
          users.push(userId);
          grants += removed.length;
          await ctx.audit({
            action: 'platform.grant.pruned',
            entity: { type: 'platform.member', id: userId },
            data: { grants: removed.length },
          });
          await ctx.emit(accessChanged, { userId, roleId: null, change: 'revoked' });
        }
        return { users, grants };
      },
    }),

    listGrants: defineService({
      input: z.object({
        userId: UserId.optional(),
        clientId: z.uuid().optional(),
        roleId: z.uuid().optional(),
        scopeId: z.uuid().optional(),
      }),
      output: z.array(GrantOutput),
      permission: 'platform.access.read',
      kind: 'query',
      async handler(input, ctx) {
        // A scope-limited reader sees only the grants they could administer.
        const access = await accessOf(ctx, identity);
        const everything = access === 'system' || holdsEverywhere(access, 'platform.access.read');
        const reach = everything ? 'all' : await reachableScopes(ctx, 'platform.grant.manage');
        if (reach !== 'all' && reach.size === 0) return [];
        return ctx.tx
          .select({
            id: roleAssignment.id,
            userId: roleAssignment.userId,
            clientId: roleAssignment.clientId,
            roleId: roleAssignment.roleId,
            roleKey: role.key,
            scopeId: roleAssignment.scopeId,
          })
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
              input.userId ? eq(roleAssignment.userId, input.userId) : undefined,
              input.clientId ? eq(roleAssignment.clientId, input.clientId) : undefined,
              input.roleId ? eq(roleAssignment.roleId, input.roleId) : undefined,
              input.scopeId ? eq(roleAssignment.scopeId, input.scopeId) : undefined,
              reach === 'all' ? undefined : inArray(roleAssignment.scopeId, [...reach]),
            ),
          )
          .orderBy(roleAssignment.userId, role.key);
      },
    }),

    myAccess: defineService({
      input: z.object({}),
      output: z.object({
        owner: z.boolean(),
        /** Permissions held organization-wide, expanded from wildcards. */
        permissions: z.array(z.string()),
        scoped: z.array(z.object({ scopeId: z.string(), permissions: z.array(z.string()) })),
        /** For an API client: permissions its roles name that a client never holds. */
        ignored: z.array(z.string()),
      }),
      permission: 'platform.access.self',
      kind: 'query',
      async handler(_input, ctx) {
        const catalogue = ctx.permissionCatalogue();
        const access = await accessOf(ctx, identity);
        if (access === 'system' || access.owner) {
          return {
            owner: access !== 'system',
            permissions: catalogue.map((c) => c.id),
            scoped: [],
            ignored: [],
          };
        }
        const allowed = (p: string) => !access.client || clientMayHold(p);
        const named = new Set([
          ...expand(access.organizationWide, catalogue),
          ...access.scoped.flatMap((s) => expand(s.permissions, catalogue)),
        ]);
        return {
          owner: false,
          permissions: catalogue
            .filter((c) => coveredBy(access.organizationWide, c.id) && allowed(c.id))
            .map((c) => c.id),
          scoped: access.scoped.map((s) => ({
            scopeId: s.scopeId,
            permissions: expand(s.permissions, catalogue).filter(allowed),
          })),
          ignored: [...named].filter((p) => !allowed(p)).sort(),
        };
      },
    }),
  };
}

export type PlatformServices = ReturnType<typeof platformServices>;
