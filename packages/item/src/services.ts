// SPDX-License-Identifier: MIT
import { Conflict, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal, boundedDecimal } from '@counterbook/core/money';
import { and, asc, desc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conversionRatio, pathExists } from './convert.js';
import type { ConversionEdge } from './convert.js';
import {
  BUILT_IN_ITEM_TYPES,
  ItemCategoryNotFound,
  ItemInvalid,
  ItemNotFound,
  ItemReferenced,
  ItemUnitNotFound,
  itemCreated,
  itemPriceRecorded,
  itemTypesPoint,
  referenceChecksPoint,
  VALUATION_METHODS,
} from './model.js';
import type { ItemType, ValuationMethod } from './model.js';
import {
  category,
  item,
  itemUnitConversion,
  itemPrice,
  settings,
  unitOfMeasure,
  unitConversion,
} from './schema.js';

const Id = z.uuid();
const Code = z.string().trim().min(1).max(64);
const Name = z.string().trim().min(1).max(200);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Currency = z.string().regex(/^[A-Z]{3}$/);
/** Up to 14 integer and 12 fraction digits. */
const DecimalString = boundedDecimal({ precision: 26, scale: 12, negative: true });
const PositiveDecimal = DecimalString.refine(
  (value) => new Decimal(value).gt(0),
  'Must be positive',
);
const Valuation = z.enum(VALUATION_METHODS);

const UnitOutput = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  active: z.boolean(),
});

const CategoryOutput = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  code: z.string().nullable(),
  name: z.string(),
  valuationMethod: Valuation.nullable(),
});

const ItemOutput = z.object({
  id: z.string(),
  categoryId: z.string().nullable(),
  type: z.string(),
  tracked: z.boolean(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.enum(['active', 'inactive']),
  valuationMethod: Valuation.nullable(),
  resolvedValuation: Valuation,
  purchaseUnitId: z.string().nullable(),
  stockUnitId: z.string().nullable(),
  issueUnitId: z.string().nullable(),
  version: z.number().int(),
});

const PriceOutput = z.object({
  id: z.string(),
  itemId: z.string(),
  supplierPartyId: z.string().nullable(),
  unitId: z.string(),
  currency: z.string(),
  amount: z.string(),
  effectiveDate: z.string(),
});

function typesOf(ctx: ServiceContext): ItemType[] {
  const extra = ctx.extensions(itemTypesPoint);
  const ids = new Set(BUILT_IN_ITEM_TYPES.map((type) => type.id));
  return [...BUILT_IN_ITEM_TYPES, ...extra.filter((type) => !ids.has(type.id))];
}

function typeOf(ctx: ServiceContext, id: string): ItemType {
  const found = typesOf(ctx).find((type) => type.id === id);
  if (!found) throw new ItemInvalid({ reason: 'type' });
  return found;
}

function canonical(value: string): string {
  return new Decimal(value).toString();
}

async function defaultValuationMethod(ctx: ServiceContext): Promise<ValuationMethod> {
  const [row] = await ctx.tx
    .select()
    .from(settings)
    .where(eq(settings.organizationId, ctx.organizationId));
  return row?.defaultValuationMethod ?? 'movingAverage';
}

async function requireUnit(ctx: ServiceContext, id: string, active = true) {
  const [row] = await ctx.tx
    .select()
    .from(unitOfMeasure)
    .where(and(eq(unitOfMeasure.organizationId, ctx.organizationId), eq(unitOfMeasure.id, id)));
  if (!row) throw new ItemUnitNotFound({ unitId: id });
  if (active && row.active !== 'active') throw new ItemInvalid({ reason: 'unit' });
  return row;
}

async function requireCategory(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(category)
    .where(and(eq(category.organizationId, ctx.organizationId), eq(category.id, id)));
  if (!row) throw new ItemCategoryNotFound({ categoryId: id });
  return row;
}

async function requireItem(ctx: ServiceContext, id: string, forUpdate = false) {
  const query = ctx.tx
    .select()
    .from(item)
    .where(and(eq(item.organizationId, ctx.organizationId), eq(item.id, id)));
  const [row] = forUpdate ? await query.for('update') : await query;
  if (!row) throw new ItemNotFound({ itemId: id });
  return row;
}

async function categoriesOf(ctx: ServiceContext) {
  return ctx.tx.select().from(category).where(eq(category.organizationId, ctx.organizationId));
}

async function assertCategoryParent(ctx: ServiceContext, id: string | undefined, parentId: string) {
  if (id === parentId) throw new ItemInvalid({ reason: 'category' });
  const byId = new Map((await categoriesOf(ctx)).map((row) => [row.id, row]));
  if (!byId.has(parentId)) await requireCategory(ctx, parentId);
  let cursor: string | null = parentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === id || seen.has(cursor)) throw new ItemInvalid({ reason: 'category' });
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
}

async function resolvedValuation(
  ctx: ServiceContext,
  row: { valuationMethod: ValuationMethod | null; categoryId: string | null },
): Promise<ValuationMethod> {
  if (row.valuationMethod) return row.valuationMethod;
  const byId = new Map((await categoriesOf(ctx)).map((entry) => [entry.id, entry]));
  let cursor = row.categoryId;
  const seen = new Set<string>();
  while (cursor) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const current = byId.get(cursor);
    if (!current) break;
    if (current.valuationMethod) return current.valuationMethod;
    cursor = current.parentId;
  }
  return defaultValuationMethod(ctx);
}

function itemOutput(
  row: typeof item.$inferSelect,
  tracked: boolean,
  resolved: ValuationMethod,
): z.output<typeof ItemOutput> {
  return {
    id: row.id,
    categoryId: row.categoryId,
    type: row.type,
    tracked,
    code: row.code,
    name: row.name,
    description: row.description,
    status: row.status,
    valuationMethod: row.valuationMethod,
    resolvedValuation: resolved,
    purchaseUnitId: row.purchaseUnitId,
    stockUnitId: row.stockUnitId,
    issueUnitId: row.issueUnitId,
    version: row.version,
  };
}

async function presentItem(ctx: ServiceContext, row: typeof item.$inferSelect) {
  return itemOutput(row, typeOf(ctx, row.type).tracked, await resolvedValuation(ctx, row));
}

async function edges(
  ctx: ServiceContext,
  itemId?: string,
): Promise<{
  globals: ConversionEdge[];
  itemRows: ConversionEdge[];
}> {
  const globals = await ctx.tx
    .select()
    .from(unitConversion)
    .where(eq(unitConversion.organizationId, ctx.organizationId));
  const itemRows = itemId
    ? await ctx.tx.select().from(itemUnitConversion).where(eq(itemUnitConversion.itemId, itemId))
    : [];
  return {
    globals: globals.map((row) => ({
      fromUnitId: row.fromUnitId,
      toUnitId: row.toUnitId,
      factor: row.factor,
    })),
    itemRows: itemRows.map((row) => ({
      fromUnitId: row.fromUnitId,
      toUnitId: row.toUnitId,
      factor: row.factor,
    })),
  };
}

/** Serializes changes to an organization's conversion graph, so two writers cannot race. */
async function lockConversions(ctx: ServiceContext): Promise<void> {
  const key = JSON.stringify(['item.conversions', ctx.organizationId]);
  await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/**
 * Both directions of a pair are one fact. Returns the stored row for either direction: the same
 * factor (or its exact reciprocal) replays, a different one conflicts.
 */
function sameFact(
  existing: { id: string; fromUnitId: string; factor: string } | undefined,
  input: { fromUnitId: string },
  factor: string,
): { id: string; factor: string } | undefined {
  if (!existing) return undefined;
  const same =
    existing.fromUnitId === input.fromUnitId
      ? existing.factor === factor
      : new Decimal(existing.factor).mul(factor).eq(1);
  if (!same) throw new Conflict({ reason: 'conversion' });
  return { id: existing.id, factor };
}

async function assertNoPath(
  ctx: ServiceContext,
  fromUnitId: string,
  toUnitId: string,
  itemId?: string,
) {
  const known = await edges(ctx, itemId);
  const ignore = { fromUnitId, toUnitId };
  const blocked = (itemRows: readonly ConversionEdge[]) =>
    pathExists(fromUnitId, toUnitId, known.globals, itemRows, ignore) ||
    pathExists(toUnitId, fromUnitId, known.globals, itemRows, ignore);
  if (blocked(known.itemRows)) throw new ItemInvalid({ reason: 'cycle' });
  if (itemId) return;
  // A new global conversion must not open a second path for any item with its own conversions.
  const rows = await ctx.tx
    .select({
      itemId: itemUnitConversion.itemId,
      fromUnitId: itemUnitConversion.fromUnitId,
      toUnitId: itemUnitConversion.toUnitId,
      factor: itemUnitConversion.factor,
    })
    .from(itemUnitConversion)
    .where(eq(itemUnitConversion.organizationId, ctx.organizationId));
  const byItem = new Map<string, ConversionEdge[]>();
  for (const row of rows) byItem.set(row.itemId, [...(byItem.get(row.itemId) ?? []), row]);
  for (const itemRows of byItem.values()) {
    if (blocked(itemRows)) throw new ItemInvalid({ reason: 'cycle' });
  }
}

async function codeTaken(ctx: ServiceContext, code: string): Promise<boolean> {
  const [taken] = await ctx.tx
    .select({ id: item.id })
    .from(item)
    .where(and(eq(item.organizationId, ctx.organizationId), eq(item.code, code)))
    .limit(1);
  return taken !== undefined;
}

/** The next series number not already used, skipping codes that were entered by hand. */
async function nextFreeCode(ctx: ServiceContext): Promise<string> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const code = await ctx.numbering.next('item.code');
    if (!(await codeTaken(ctx, code))) return code;
  }
  throw new Error('item.code: no free number in 1000 attempts');
}

export const services = {
  setDefaultValuationMethod: defineService({
    input: z.object({ valuationMethod: Valuation }),
    output: z.object({ valuationMethod: Valuation }),
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      await ctx.tx
        .insert(settings)
        .values({
          organizationId: ctx.organizationId,
          defaultValuationMethod: input.valuationMethod,
        })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: { defaultValuationMethod: input.valuationMethod, updatedAt: new Date() },
        });
      return { valuationMethod: input.valuationMethod };
    },
  }),

  createUnit: defineService({
    input: z.object({ id: Id.optional(), code: Code, name: Name }),
    output: UnitOutput,
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const [existing] = await ctx.tx
        .select()
        .from(unitOfMeasure)
        .where(
          and(
            eq(unitOfMeasure.organizationId, ctx.organizationId),
            eq(unitOfMeasure.code, input.code),
          ),
        );
      if (existing) {
        if (existing.name !== input.name) throw new Conflict({ reason: 'unit code' });
        return {
          id: existing.id,
          code: existing.code,
          name: existing.name,
          active: existing.active === 'active',
        };
      }
      const id = input.id ?? uuidv7();
      await ctx.tx.insert(unitOfMeasure).values({
        id,
        organizationId: ctx.organizationId,
        code: input.code,
        name: input.name,
      });
      return { id, code: input.code, name: input.name, active: true };
    },
  }),

  listUnits: defineService({
    input: z.object({}),
    output: z.array(UnitOutput),
    permission: 'item.read',
    kind: 'query',
    async handler(_input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(unitOfMeasure)
        .where(eq(unitOfMeasure.organizationId, ctx.organizationId))
        .orderBy(asc(unitOfMeasure.code));
      return rows.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        active: row.active === 'active',
      }));
    },
  }),

  setUnitConversion: defineService({
    input: z.object({ fromUnitId: Id, toUnitId: Id, factor: PositiveDecimal }),
    output: z.object({ id: z.string(), factor: z.string() }),
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.fromUnitId === input.toUnitId) throw new ItemInvalid({ reason: 'unit' });
      await requireUnit(ctx, input.fromUnitId);
      await requireUnit(ctx, input.toUnitId);
      const factor = canonical(input.factor);
      await lockConversions(ctx);
      const [existing] = await ctx.tx
        .select()
        .from(unitConversion)
        .where(
          and(
            eq(unitConversion.organizationId, ctx.organizationId),
            or(
              and(
                eq(unitConversion.fromUnitId, input.fromUnitId),
                eq(unitConversion.toUnitId, input.toUnitId),
              ),
              and(
                eq(unitConversion.fromUnitId, input.toUnitId),
                eq(unitConversion.toUnitId, input.fromUnitId),
              ),
            ),
          ),
        );
      const replay = sameFact(existing, input, factor);
      if (replay) return replay;
      await assertNoPath(ctx, input.fromUnitId, input.toUnitId);
      const id = uuidv7();
      await ctx.tx.insert(unitConversion).values({
        id,
        organizationId: ctx.organizationId,
        fromUnitId: input.fromUnitId,
        toUnitId: input.toUnitId,
        factor,
      });
      return { id, factor };
    },
  }),

  removeUnitConversion: defineService({
    input: z.object({ id: Id }),
    output: z.object({ id: z.string() }),
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const [row] = await ctx.tx
        .delete(unitConversion)
        .where(
          and(
            eq(unitConversion.organizationId, ctx.organizationId),
            eq(unitConversion.id, input.id),
          ),
        )
        .returning({ id: unitConversion.id });
      if (!row) throw new ItemInvalid({ reason: 'conversion' });
      return { id: row.id };
    },
  }),

  createCategory: defineService({
    input: z.object({
      id: Id.optional(),
      parentId: Id.optional(),
      code: Code.optional(),
      name: Name,
      valuationMethod: Valuation.optional(),
    }),
    output: CategoryOutput,
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.parentId) await assertCategoryParent(ctx, undefined, input.parentId);
      if (input.code) {
        const [taken] = await ctx.tx
          .select({ id: category.id })
          .from(category)
          .where(
            and(eq(category.organizationId, ctx.organizationId), eq(category.code, input.code)),
          );
        if (taken) throw new Conflict({ reason: 'category code' });
      }
      const id = input.id ?? uuidv7();
      await ctx.tx.insert(category).values({
        id,
        organizationId: ctx.organizationId,
        parentId: input.parentId ?? null,
        code: input.code ?? null,
        name: input.name,
        valuationMethod: input.valuationMethod ?? null,
      });
      return {
        id,
        parentId: input.parentId ?? null,
        code: input.code ?? null,
        name: input.name,
        valuationMethod: input.valuationMethod ?? null,
      };
    },
  }),

  updateCategory: defineService({
    input: z.object({
      categoryId: Id,
      parentId: Id.nullable().optional(),
      name: Name.optional(),
      valuationMethod: Valuation.nullable().optional(),
    }),
    output: CategoryOutput,
    permission: 'item.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await requireCategory(ctx, input.categoryId);
      const parentId = input.parentId === undefined ? row.parentId : input.parentId;
      if (parentId) await assertCategoryParent(ctx, row.id, parentId);
      const [updated] = await ctx.tx
        .update(category)
        .set({
          parentId,
          ...(input.name ? { name: input.name } : {}),
          ...(input.valuationMethod !== undefined
            ? { valuationMethod: input.valuationMethod }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(category.id, row.id))
        .returning();
      if (!updated) throw new ItemCategoryNotFound({ categoryId: row.id });
      return {
        id: updated.id,
        parentId: updated.parentId,
        code: updated.code,
        name: updated.name,
        valuationMethod: updated.valuationMethod,
      };
    },
  }),

  listCategories: defineService({
    input: z.object({}),
    output: z.array(CategoryOutput),
    permission: 'item.read',
    kind: 'query',
    async handler(_input, ctx) {
      const rows = await categoriesOf(ctx);
      return rows
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row) => ({
          id: row.id,
          parentId: row.parentId,
          code: row.code,
          name: row.name,
          valuationMethod: row.valuationMethod,
        }));
    },
  }),

  createItem: defineService({
    input: z.object({
      id: Id.optional(),
      type: z.string().min(1).max(64),
      name: Name,
      code: Code.optional(),
      categoryId: Id.optional(),
      description: z.string().max(4000).optional(),
      valuationMethod: Valuation.optional(),
      purchaseUnitId: Id.optional(),
      stockUnitId: Id.optional(),
      issueUnitId: Id.optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: ItemOutput,
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const kind = typeOf(ctx, input.type);
      if (input.categoryId) await requireCategory(ctx, input.categoryId);
      const stockUnitId = input.stockUnitId;
      if (kind.tracked && !stockUnitId) throw new ItemInvalid({ reason: 'tracked' });
      if (stockUnitId) await requireUnit(ctx, stockUnitId);
      const purchaseUnitId = input.purchaseUnitId ?? stockUnitId;
      const issueUnitId = input.issueUnitId ?? stockUnitId;
      if (purchaseUnitId) await requireUnit(ctx, purchaseUnitId);
      if (issueUnitId) await requireUnit(ctx, issueUnitId);
      if (input.id) {
        // A retry with the same id returns the item it created.
        const [existing] = await ctx.tx.select().from(item).where(eq(item.id, input.id));
        if (existing) {
          if (
            existing.organizationId === ctx.organizationId &&
            (input.code === undefined || input.code === existing.code)
          ) {
            return presentItem(ctx, existing);
          }
          throw new Conflict({ reason: 'item id' });
        }
      }
      let code = input.code;
      if (code !== undefined) {
        if (await codeTaken(ctx, code)) throw new Conflict({ reason: 'item code' });
      } else {
        code = await nextFreeCode(ctx);
      }
      const id = input.id ?? uuidv7();
      // Items hold no personal data: core refuses a `pii` extension field on them at startup.
      const { customFields } = ctx.extensionFields.parse('item.item', input.customFields ?? {});
      await ctx.tx.insert(item).values({
        id,
        organizationId: ctx.organizationId,
        categoryId: input.categoryId ?? null,
        type: kind.id,
        code,
        name: input.name,
        description: input.description ?? null,
        valuationMethod: input.valuationMethod ?? null,
        purchaseUnitId: purchaseUnitId ?? null,
        stockUnitId: stockUnitId ?? null,
        issueUnitId: issueUnitId ?? null,
        customFields,
      });
      await ctx.emit(itemCreated, { itemId: id, code, type: kind.id });
      const created = await requireItem(ctx, id);
      return presentItem(ctx, created);
    },
  }),

  updateItem: defineService({
    input: z.object({
      itemId: Id,
      version: z.number().int().min(1),
      name: Name.optional(),
      description: z.string().max(4000).nullable().optional(),
      categoryId: Id.nullable().optional(),
      valuationMethod: Valuation.nullable().optional(),
      purchaseUnitId: Id.nullable().optional(),
      stockUnitId: Id.nullable().optional(),
      issueUnitId: Id.nullable().optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
    output: ItemOutput,
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await requireItem(ctx, input.itemId, true);
      if (row.version !== input.version) throw new Conflict({ reason: 'version' });
      const kind = typeOf(ctx, row.type);
      const stockUnitId = input.stockUnitId === undefined ? row.stockUnitId : input.stockUnitId;
      if (kind.tracked && !stockUnitId) throw new ItemInvalid({ reason: 'tracked' });
      for (const unitId of [stockUnitId, input.purchaseUnitId, input.issueUnitId]) {
        if (unitId) await requireUnit(ctx, unitId);
      }
      if (input.categoryId) await requireCategory(ctx, input.categoryId);
      const [updated] = await ctx.tx
        .update(item)
        .set({
          version: row.version + 1,
          updatedAt: new Date(),
          ...(input.name ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
          ...(input.valuationMethod !== undefined
            ? { valuationMethod: input.valuationMethod }
            : {}),
          ...(input.purchaseUnitId !== undefined ? { purchaseUnitId: input.purchaseUnitId } : {}),
          ...(input.stockUnitId !== undefined ? { stockUnitId: input.stockUnitId } : {}),
          ...(input.issueUnitId !== undefined ? { issueUnitId: input.issueUnitId } : {}),
          ...(input.status ? { status: input.status } : {}),
        })
        .where(and(eq(item.id, row.id), eq(item.version, row.version)))
        .returning();
      if (!updated) throw new Conflict({ reason: 'version' });
      return presentItem(ctx, updated);
    },
  }),

  getItem: defineService({
    input: z.object({ itemId: Id }),
    output: ItemOutput,
    permission: 'item.read',
    kind: 'query',
    handler: async (input, ctx) => presentItem(ctx, await requireItem(ctx, input.itemId)),
  }),

  listItems: defineService({
    input: z.object({
      type: z.string().min(1).max(64).optional(),
      categoryId: Id.optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
    output: z.array(ItemOutput),
    permission: 'item.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(item)
        .where(
          and(
            eq(item.organizationId, ctx.organizationId),
            input.type ? eq(item.type, input.type) : undefined,
            input.categoryId ? eq(item.categoryId, input.categoryId) : undefined,
            input.status ? eq(item.status, input.status) : undefined,
          ),
        )
        .orderBy(asc(item.code));
      const out = [];
      for (const row of rows) out.push(await presentItem(ctx, row));
      return out;
    },
  }),

  deleteItem: defineService({
    input: z.object({ itemId: Id }),
    output: z.object({ itemId: z.string() }),
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireItem(ctx, input.itemId);
      for (const check of ctx.extensions(referenceChecksPoint)) {
        if (await check.isReferenced(ctx, input.itemId)) {
          throw new ItemReferenced({ itemId: input.itemId });
        }
      }
      await ctx.tx.delete(item).where(eq(item.id, input.itemId));
      return { itemId: input.itemId };
    },
  }),

  setItemUnitConversion: defineService({
    input: z.object({ itemId: Id, fromUnitId: Id, toUnitId: Id, factor: PositiveDecimal }),
    output: z.object({ id: z.string(), factor: z.string() }),
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.fromUnitId === input.toUnitId) throw new ItemInvalid({ reason: 'unit' });
      await requireItem(ctx, input.itemId);
      await requireUnit(ctx, input.fromUnitId);
      await requireUnit(ctx, input.toUnitId);
      const factor = canonical(input.factor);
      await lockConversions(ctx);
      const [existing] = await ctx.tx
        .select()
        .from(itemUnitConversion)
        .where(
          and(
            eq(itemUnitConversion.itemId, input.itemId),
            or(
              and(
                eq(itemUnitConversion.fromUnitId, input.fromUnitId),
                eq(itemUnitConversion.toUnitId, input.toUnitId),
              ),
              and(
                eq(itemUnitConversion.fromUnitId, input.toUnitId),
                eq(itemUnitConversion.toUnitId, input.fromUnitId),
              ),
            ),
          ),
        );
      const replay = sameFact(existing, input, factor);
      if (replay) return replay;
      await assertNoPath(ctx, input.fromUnitId, input.toUnitId, input.itemId);
      const id = uuidv7();
      await ctx.tx.insert(itemUnitConversion).values({
        id,
        organizationId: ctx.organizationId,
        itemId: input.itemId,
        fromUnitId: input.fromUnitId,
        toUnitId: input.toUnitId,
        factor,
      });
      return { id, factor };
    },
  }),

  removeItemUnitConversion: defineService({
    input: z.object({ id: Id }),
    output: z.object({ id: z.string() }),
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const [row] = await ctx.tx
        .delete(itemUnitConversion)
        .where(
          and(
            eq(itemUnitConversion.organizationId, ctx.organizationId),
            eq(itemUnitConversion.id, input.id),
          ),
        )
        .returning({ id: itemUnitConversion.id });
      if (!row) throw new ItemInvalid({ reason: 'conversion' });
      return { id: row.id };
    },
  }),

  convert: defineService({
    input: z.object({
      quantity: DecimalString,
      fromUnitId: Id,
      toUnitId: Id,
      itemId: Id.optional(),
    }),
    output: z.object({ quantity: z.string(), factor: z.string() }),
    permission: 'item.read',
    kind: 'query',
    async handler(input, ctx) {
      await requireUnit(ctx, input.fromUnitId, false);
      await requireUnit(ctx, input.toUnitId, false);
      if (input.itemId) await requireItem(ctx, input.itemId);
      const known = await edges(ctx, input.itemId);
      const ratio = conversionRatio(
        input.fromUnitId,
        input.toUnitId,
        known.globals,
        known.itemRows,
      );
      if (!ratio) throw new ItemInvalid({ reason: 'conversion' });
      return {
        factor: ratio.num.div(ratio.den).toString(),
        quantity: new Decimal(input.quantity).mul(ratio.num).div(ratio.den).toString(),
      };
    },
  }),

  recordPrice: defineService({
    input: z.object({
      id: Id.optional(),
      itemId: Id,
      supplierPartyId: Id.optional(),
      unitId: Id,
      currency: Currency,
      amount: PositiveDecimal,
      effectiveDate: IsoDate,
    }),
    output: PriceOutput,
    permission: 'item.write',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireItem(ctx, input.itemId);
      await requireUnit(ctx, input.unitId);
      const id = input.id ?? uuidv7();
      const amount = canonical(input.amount);
      if (input.id) {
        // A retry with the same id and content returns the price it recorded.
        const [existing] = await ctx.tx.select().from(itemPrice).where(eq(itemPrice.id, input.id));
        if (existing) {
          const same =
            existing.organizationId === ctx.organizationId &&
            existing.itemId === input.itemId &&
            existing.supplierPartyId === (input.supplierPartyId ?? null) &&
            existing.unitId === input.unitId &&
            existing.currency === input.currency &&
            existing.amount === amount &&
            existing.effectiveDate === input.effectiveDate;
          if (!same) throw new Conflict({ reason: 'price id' });
          return {
            id,
            itemId: existing.itemId,
            supplierPartyId: existing.supplierPartyId,
            unitId: existing.unitId,
            currency: existing.currency,
            amount: existing.amount,
            effectiveDate: existing.effectiveDate,
          };
        }
      }
      await ctx.tx.insert(itemPrice).values({
        id,
        organizationId: ctx.organizationId,
        itemId: input.itemId,
        supplierPartyId: input.supplierPartyId ?? null,
        unitId: input.unitId,
        currency: input.currency,
        amount,
        effectiveDate: input.effectiveDate,
      });
      await ctx.emit(itemPriceRecorded, {
        itemId: input.itemId,
        priceId: id,
        supplierPartyId: input.supplierPartyId ?? null,
        amount,
        currency: input.currency,
        effectiveDate: input.effectiveDate,
      });
      return {
        id,
        itemId: input.itemId,
        supplierPartyId: input.supplierPartyId ?? null,
        unitId: input.unitId,
        currency: input.currency,
        amount,
        effectiveDate: input.effectiveDate,
      };
    },
  }),

  priceAt: defineService({
    input: z.object({
      itemId: Id,
      unitId: Id,
      asOf: IsoDate,
      supplierPartyId: Id.optional(),
      currency: Currency.optional(),
    }),
    output: PriceOutput.nullable(),
    permission: 'item.read',
    kind: 'query',
    async handler(input, ctx) {
      const supplier = input.supplierPartyId
        ? eq(itemPrice.supplierPartyId, input.supplierPartyId)
        : isNull(itemPrice.supplierPartyId);
      const [row] = await ctx.tx
        .select()
        .from(itemPrice)
        .where(
          and(
            eq(itemPrice.organizationId, ctx.organizationId),
            eq(itemPrice.itemId, input.itemId),
            eq(itemPrice.unitId, input.unitId),
            supplier,
            lte(itemPrice.effectiveDate, input.asOf),
            input.currency ? eq(itemPrice.currency, input.currency) : undefined,
          ),
        )
        .orderBy(desc(itemPrice.effectiveDate), desc(itemPrice.createdAt))
        .limit(1);
      if (!row) return null;
      const match = row;
      return {
        id: match.id,
        itemId: match.itemId,
        supplierPartyId: match.supplierPartyId,
        unitId: match.unitId,
        currency: match.currency,
        amount: match.amount,
        effectiveDate: match.effectiveDate,
      };
    },
  }),

  listPrices: defineService({
    input: z.object({ itemId: Id }),
    output: z.array(PriceOutput),
    permission: 'item.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(itemPrice)
        .where(
          and(eq(itemPrice.organizationId, ctx.organizationId), eq(itemPrice.itemId, input.itemId)),
        )
        .orderBy(desc(itemPrice.effectiveDate), desc(itemPrice.createdAt));
      return rows.map((row) => ({
        id: row.id,
        itemId: row.itemId,
        supplierPartyId: row.supplierPartyId,
        unitId: row.unitId,
        currency: row.currency,
        amount: row.amount,
        effectiveDate: row.effectiveDate,
      }));
    },
  }),

  valuation: defineService({
    input: z.object({ itemId: Id }),
    output: z.object({ itemId: z.string(), method: Valuation }),
    permission: 'item.read',
    kind: 'query',
    async handler(input, ctx) {
      const row = await requireItem(ctx, input.itemId);
      return { itemId: row.id, method: await resolvedValuation(ctx, row) };
    },
  }),
};

export type ItemServices = typeof services;
