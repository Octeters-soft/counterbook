// SPDX-License-Identifier: MIT
import { accountingRef } from '@counterbook/accounting';
import { Conflict, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  InventoryInvalid,
  InventoryLocationInactive,
  InventoryLocationNotFound,
  InventoryVersionConflict,
} from './model.js';
import { location, movement } from './schema.js';

const Id = z.uuid();
const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
const MAX_DEPTH = 10;

export const LocationOutput = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
  isGroup: z.boolean(),
  kind: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  status: z.enum(['active', 'inactive']),
  address: z.string().nullable(),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  version: z.number().int(),
});
export type LocationOutput = z.output<typeof LocationOutput>;

type LocationRow = typeof location.$inferSelect;

export function presentLocation(row: LocationRow): LocationOutput {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    parentId: row.parentId,
    isGroup: row.isGroup,
    kind: row.kind,
    dimensions: row.dimensions,
    status: row.status,
    address: row.address,
    customFields: row.customFields,
    version: row.version,
  };
}

export async function findLocation(
  ctx: ServiceContext,
  id: string,
  lock = false,
): Promise<LocationRow> {
  const q = ctx.tx
    .select()
    .from(location)
    .where(and(eq(location.organizationId, ctx.organizationId), eq(location.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new InventoryLocationNotFound({ locationId: id });
  return row;
}

/** The location and its ancestors, nearest first. */
export async function locationChain(ctx: ServiceContext, id: string): Promise<LocationRow[]> {
  const chain: LocationRow[] = [];
  let next: string | null = id;
  while (next && chain.length <= MAX_DEPTH) {
    const row = await findLocation(ctx, next);
    chain.push(row);
    next = row.parentId;
  }
  return chain;
}

async function checkParent(ctx: ServiceContext, parentId: string, selfId?: string) {
  const chain = await locationChain(ctx, parentId);
  const parent = chain[0];
  if (!parent?.isGroup) throw new InventoryInvalid({ reason: 'parent_not_group' });
  if (selfId && chain.some((row) => row.id === selfId)) {
    throw new InventoryInvalid({ reason: 'cycle' });
  }
  if (chain.length >= MAX_DEPTH) throw new InventoryInvalid({ reason: 'too_deep' });
}

export async function checkDimensions(ctx: ServiceContext, dimensions: Record<string, string>) {
  if (!Object.keys(dimensions).length) return;
  const result = await ctx.plugin(accountingRef).validateDimensions({ dimensions });
  if (!result.valid) {
    const first = result.problems[0];
    throw new InventoryInvalid({ reason: `dimensions: ${JSON.stringify(first ?? {})}` });
  }
}

export const locationServices = {
  createLocation: defineService({
    input: z.object({
      id: Id.optional(),
      code: z.string().trim().min(1).max(32),
      name: z.string().trim().min(1).max(200),
      parentId: Id.optional(),
      isGroup: z.boolean().optional(),
      kind: z.string().trim().min(1).max(64).optional(),
      dimensions: Dimensions.optional(),
      address: z.string().max(1000).optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: LocationOutput,
    permission: 'inventory.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx.select().from(location).where(eq(location.id, input.id));
        if (existing) {
          if (existing.organizationId === ctx.organizationId && existing.code === input.code) {
            return presentLocation(existing);
          }
          throw new Conflict({ reason: 'location id' });
        }
      }
      if (input.parentId) await checkParent(ctx, input.parentId);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const { customFields } = ctx.extensionFields.parse(
        'inventory.location',
        input.customFields ?? {},
      );
      const [row] = await ctx.tx
        .insert(location)
        .values({
          id: input.id ?? uuidv7(),
          organizationId: ctx.organizationId,
          code: input.code,
          name: input.name,
          parentId: input.parentId ?? null,
          isGroup: input.isGroup ?? false,
          kind: input.kind ?? null,
          dimensions: input.dimensions ?? {},
          address: input.address ?? null,
          customFields,
        })
        .onConflictDoNothing()
        .returning();
      if (!row) throw new Conflict({ reason: 'location code' });
      await ctx.audit({
        action: 'inventory.location.created',
        entity: { type: 'inventory.location', id: row.id },
        data: { code: row.code },
      });
      return presentLocation(row);
    },
  }),

  updateLocation: defineService({
    input: z.object({
      locationId: Id,
      version: z.number().int(),
      name: z.string().trim().min(1).max(200).optional(),
      parentId: Id.nullable().optional(),
      kind: z.string().trim().min(1).max(64).nullable().optional(),
      dimensions: Dimensions.optional(),
      status: z.enum(['active', 'inactive']).optional(),
      address: z.string().max(1000).nullable().optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: LocationOutput,
    permission: 'inventory.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await findLocation(ctx, input.locationId, true);
      if (row.version !== input.version) throw new InventoryVersionConflict({ id: row.id });
      if (input.parentId) await checkParent(ctx, input.parentId, row.id);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const set: Partial<typeof location.$inferInsert> = {
        version: row.version + 1,
        updatedAt: new Date(),
      };
      if (input.name !== undefined) set.name = input.name;
      if (input.parentId !== undefined) set.parentId = input.parentId;
      if (input.kind !== undefined) set.kind = input.kind;
      if (input.dimensions !== undefined) set.dimensions = input.dimensions;
      if (input.status !== undefined) set.status = input.status;
      if (input.address !== undefined) set.address = input.address;
      if (input.customFields !== undefined) {
        set.customFields = ctx.extensionFields.parse(
          'inventory.location',
          input.customFields,
        ).customFields;
      }
      const [updated] = await ctx.tx
        .update(location)
        .set(set)
        .where(eq(location.id, row.id))
        .returning();
      if (!updated) throw new InventoryLocationNotFound({ locationId: row.id });
      await ctx.audit({
        action: 'inventory.location.updated',
        entity: { type: 'inventory.location', id: row.id },
        data: { version: updated.version },
      });
      return presentLocation(updated);
    },
  }),

  getLocation: defineService({
    input: z.object({ locationId: Id }),
    output: LocationOutput,
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      return presentLocation(await findLocation(ctx, input.locationId));
    },
  }),

  listLocations: defineService({
    input: z.object({ parentId: Id.nullable().optional() }),
    output: z.array(LocationOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(location)
        .where(eq(location.organizationId, ctx.organizationId))
        .orderBy(asc(location.code));
      return rows
        .filter((row) => input.parentId === undefined || row.parentId === input.parentId)
        .map(presentLocation);
    },
  }),
};

/** A group location cannot hold stock, and an inactive one refuses movements. */
export async function stockLocation(ctx: ServiceContext, id: string): Promise<LocationRow> {
  const row = await findLocation(ctx, id);
  if (row.isGroup) throw new InventoryInvalid({ reason: 'group_location' });
  if (row.status !== 'active') throw new InventoryLocationInactive({ locationId: id });
  return row;
}

/** Whether any movement uses the location (kept for a later delete service). */
export async function locationUsed(ctx: ServiceContext, id: string): Promise<boolean> {
  const [row] = await ctx.tx
    .select({ id: movement.id })
    .from(movement)
    .where(and(eq(movement.organizationId, ctx.organizationId), eq(movement.locationId, id)))
    .limit(1);
  return row !== undefined;
}
