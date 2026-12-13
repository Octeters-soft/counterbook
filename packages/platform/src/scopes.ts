// SPDX-License-Identifier: MIT
import { Conflict, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  PlatformScopeInactive,
  PlatformScopeInvalid,
  PlatformScopeNotFound,
  PlatformScopeTypeUnknown,
  scopeCreated,
  scopeMoved,
  scopeTypesPoint,
} from './model.js';
import type { ScopeType } from './model.js';
import { scope, scopeHierarchy } from './schema.js';

export const ScopeOutput = z.object({
  id: z.string(),
  type: z.string(),
  code: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
  active: z.boolean(),
});
export type Scope = z.output<typeof ScopeOutput>;

const Code = z.string().trim().min(1).max(64);
const Name = z.string().trim().min(1).max(200);

type ScopeRow = typeof scope.$inferSelect;

function present(row: ScopeRow): Scope {
  return {
    id: row.id,
    type: row.type,
    code: row.code,
    name: row.name,
    parentId: row.parentId,
    active: row.active,
  };
}

function scopeType(ctx: ServiceContext, type: string): ScopeType {
  const found = ctx.extensions(scopeTypesPoint).filter((t) => t.type === type);
  if (found.length === 0) throw new PlatformScopeTypeUnknown({ type });
  if (found.length > 1) throw new PlatformScopeInvalid({ reason: `duplicate_type:${type}` });
  return found[0] as ScopeType;
}

async function load(ctx: ServiceContext, id: string, lock = false): Promise<ScopeRow> {
  const q = ctx.tx
    .select()
    .from(scope)
    .where(and(eq(scope.organizationId, ctx.organizationId), eq(scope.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new PlatformScopeNotFound({ scopeId: id });
  return row;
}

/** The parent a scope of `type` may take: same organization, an allowed type, active. */
async function checkParent(
  ctx: ServiceContext,
  type: ScopeType,
  parentId: string | null | undefined,
): Promise<ScopeRow | null> {
  if (!parentId) {
    if (type.parents.length > 0) throw new PlatformScopeInvalid({ reason: 'parent_required' });
    return null;
  }
  const parent = await load(ctx, parentId);
  if (!type.parents.includes(parent.type)) {
    throw new PlatformScopeInvalid({ scopeId: parentId, reason: `parent_type:${parent.type}` });
  }
  if (!parent.active) throw new PlatformScopeInactive({ scopeId: parentId });
  return parent;
}

export const scopeServices = {
  createScope: defineService({
    input: z.object({
      id: z.uuid().optional(),
      type: z.string().min(1).max(64),
      code: Code,
      name: Name,
      parentId: z.uuid().optional(),
    }),
    output: ScopeOutput,
    permission: 'platform.scope.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const type = scopeType(ctx, input.type);
      if (input.id) {
        // A retry with the same id and content returns the scope.
        const [done] = await ctx.tx.select().from(scope).where(eq(scope.id, input.id));
        if (done) {
          const same =
            done.organizationId === ctx.organizationId &&
            done.type === input.type &&
            done.code === input.code &&
            done.name === input.name &&
            done.parentId === (input.parentId ?? null);
          if (!same) throw new Conflict({ reason: 'scope id' });
          return present(done);
        }
      }
      const parent = await checkParent(ctx, type, input.parentId);
      const [taken] = await ctx.tx
        .select({ id: scope.id })
        .from(scope)
        .where(
          and(
            eq(scope.organizationId, ctx.organizationId),
            eq(scope.type, input.type),
            eq(scope.code, input.code),
          ),
        );
      if (taken) throw new Conflict({ reason: 'scope code' });
      const id = input.id ?? uuidv7();
      const [row] = await ctx.tx
        .insert(scope)
        .values({
          id,
          organizationId: ctx.organizationId,
          type: input.type,
          code: input.code,
          name: input.name,
          parentId: parent?.id ?? null,
        })
        .returning();
      if (!row) throw new Error('unreachable: insert returned no row');
      // Itself at depth 0, then every ancestor of the parent one level further away.
      await ctx.tx.insert(scopeHierarchy).values({
        organizationId: ctx.organizationId,
        ancestorId: id,
        descendantId: id,
        depth: 0,
      });
      if (parent) {
        await ctx.tx.execute(sql`
          INSERT INTO cb_platform.scope_hierarchy (organization_id, ancestor_id, descendant_id, depth)
          SELECT organization_id, ancestor_id, ${id}::uuid, depth + 1
            FROM cb_platform.scope_hierarchy
           WHERE descendant_id = ${parent.id}::uuid`);
      }
      await ctx.audit({
        action: 'platform.scope.created',
        entity: { type: 'platform.scope', id },
        data: { type: input.type, code: input.code, parentId: parent?.id ?? null },
      });
      await ctx.emit(scopeCreated, { scopeId: id, type: input.type, parentId: parent?.id ?? null });
      return present(row);
    },
  }),

  updateScope: defineService({
    input: z.object({
      scopeId: z.uuid(),
      code: Code.optional(),
      name: Name.optional(),
      /** An inactive scope keeps its grants and history and refuses new work. */
      active: z.boolean().optional(),
    }),
    output: ScopeOutput,
    permission: 'platform.scope.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const row = await load(ctx, input.scopeId, true);
      if (input.code !== undefined && input.code !== row.code) {
        const [taken] = await ctx.tx
          .select({ id: scope.id })
          .from(scope)
          .where(
            and(
              eq(scope.organizationId, ctx.organizationId),
              eq(scope.type, row.type),
              eq(scope.code, input.code),
            ),
          );
        if (taken) throw new Conflict({ reason: 'scope code' });
      }
      const [updated] = await ctx.tx
        .update(scope)
        .set({
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          updatedAt: new Date(),
        })
        .where(eq(scope.id, row.id))
        .returning();
      if (!updated) throw new Error('unreachable: update returned no row');
      await ctx.audit({
        action: 'platform.scope.updated',
        entity: { type: 'platform.scope', id: row.id },
        data: {
          before: { code: row.code, name: row.name, active: row.active },
          after: { code: updated.code, name: updated.name, active: updated.active },
        },
      });
      return present(updated);
    },
  }),

  moveScope: defineService({
    input: z.object({ scopeId: z.uuid(), parentId: z.uuid().nullable() }),
    output: ScopeOutput,
    permission: 'platform.scope.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const row = await load(ctx, input.scopeId, true);
      if (row.parentId === input.parentId) return present(row);
      const parent = await checkParent(ctx, scopeType(ctx, row.type), input.parentId);
      const subtree = await ctx.tx
        .select({ id: scopeHierarchy.descendantId })
        .from(scopeHierarchy)
        .where(eq(scopeHierarchy.ancestorId, row.id));
      const inside = subtree.map((s) => s.id);
      if (parent && inside.includes(parent.id)) {
        throw new PlatformScopeInvalid({ scopeId: parent.id, reason: 'cycle' });
      }
      // Cut the subtree from its old ancestors, then hang it under the new parent's chain.
      await ctx.tx
        .delete(scopeHierarchy)
        .where(
          and(
            inArray(scopeHierarchy.descendantId, inside),
            notInArray(scopeHierarchy.ancestorId, inside),
          ),
        );
      if (parent) {
        await ctx.tx.execute(sql`
          INSERT INTO cb_platform.scope_hierarchy (organization_id, ancestor_id, descendant_id, depth)
          SELECT up.organization_id, up.ancestor_id, down.descendant_id, up.depth + down.depth + 1
            FROM cb_platform.scope_hierarchy up, cb_platform.scope_hierarchy down
           WHERE up.descendant_id = ${parent.id}::uuid
             AND down.ancestor_id = ${row.id}::uuid`);
      }
      const [moved] = await ctx.tx
        .update(scope)
        .set({ parentId: parent?.id ?? null, updatedAt: new Date() })
        .where(eq(scope.id, row.id))
        .returning();
      if (!moved) throw new Error('unreachable: update returned no row');
      await ctx.audit({
        action: 'platform.scope.moved',
        entity: { type: 'platform.scope', id: row.id },
        data: { from: row.parentId, to: parent?.id ?? null },
      });
      await ctx.emit(scopeMoved, { scopeId: row.id, from: row.parentId, to: parent?.id ?? null });
      return present(moved);
    },
  }),

  listScopes: defineService({
    input: z.object({
      type: z.string().optional(),
      /** Every scope under this one, at any depth. */
      under: z.uuid().optional(),
      includeInactive: z.boolean().default(false),
    }),
    output: z.array(ScopeOutput),
    permission: 'platform.scope.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(scope)
        .where(
          and(
            eq(scope.organizationId, ctx.organizationId),
            input.type ? eq(scope.type, input.type) : undefined,
            input.includeInactive ? undefined : eq(scope.active, true),
            input.under
              ? inArray(
                  scope.id,
                  ctx.tx
                    .select({ id: scopeHierarchy.descendantId })
                    .from(scopeHierarchy)
                    .where(
                      and(
                        eq(scopeHierarchy.organizationId, ctx.organizationId),
                        eq(scopeHierarchy.ancestorId, input.under),
                        sql`${scopeHierarchy.depth} > 0`,
                      ),
                    ),
                )
              : undefined,
          ),
        )
        .orderBy(scope.type, scope.code);
      return rows.map(present);
    },
  }),
};
