// SPDX-License-Identifier: MIT
import { accountingRef } from '@counterbook/accounting';
import type { AccountRef } from '@counterbook/accounting';
import { defineService } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { itemRef } from '@counterbook/item';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { findLocation, locationChain } from './locations.js';
import { BUILT_IN_PURPOSES, InventoryInvalid, issuePurposesPoint, MAPPING_KEYS } from './model.js';
import type { IssuePurpose } from './model.js';
import { adjustmentReason, stockAccountOverride } from './schema.js';

const Id = z.uuid();
const AppliesTo = z.enum(['item', 'category', 'location']);

export const AccountRefInput = z.union([
  z.object({ id: z.uuid() }).strict(),
  z.object({ code: z.string().min(1).max(32) }).strict(),
  z.object({ mapping: z.string().min(1).max(128) }).strict(),
]);

export const StockAccountOutput = z.object({
  appliesTo: AppliesTo,
  appliesToId: z.string(),
  accountId: z.string(),
});

export const ReasonOutput = z.object({
  code: z.string(),
  name: z.string(),
  direction: z.enum(['in', 'out', 'both']),
  account: AccountRefInput.nullable(),
  active: z.boolean(),
});
export type ReasonOutput = z.output<typeof ReasonOutput>;

type ReasonRow = typeof adjustmentReason.$inferSelect;

function presentReason(row: ReasonRow): ReasonOutput {
  return {
    code: row.code,
    name: row.name,
    direction: row.direction,
    account: (row.account as AccountRef | null) ?? null,
    active: row.active,
  };
}

async function requireStockSubtype(ctx: ServiceContext, accountId: string) {
  const acct = await ctx.plugin(accountingRef).getAccount({ accountId });
  if (acct.isGroup || acct.subtype !== 'stock') {
    throw new InventoryInvalid({ reason: 'not_stock_account' });
  }
  if (acct.status !== 'active') throw new InventoryInvalid({ reason: 'account_inactive' });
}

async function requireAppliesTo(
  ctx: ServiceContext,
  scope: z.output<typeof AppliesTo>,
  id: string,
) {
  if (scope === 'item') await ctx.plugin(itemRef).getItem({ itemId: id });
  else if (scope === 'location') await findLocation(ctx, id);
  else {
    const categories = await ctx.plugin(itemRef).listCategories({});
    if (!categories.some((c) => c.id === id)) {
      throw new InventoryInvalid({ reason: 'category_not_found' });
    }
  }
}

export const accountServices = {
  setStockAccount: defineService({
    input: z.object({ appliesTo: AppliesTo, appliesToId: Id, accountId: Id.nullable() }),
    output: StockAccountOutput.nullable(),
    permission: 'inventory.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireAppliesTo(ctx, input.appliesTo, input.appliesToId);
      const key = and(
        eq(stockAccountOverride.organizationId, ctx.organizationId),
        eq(stockAccountOverride.appliesTo, input.appliesTo),
        eq(stockAccountOverride.appliesToId, input.appliesToId),
      );
      if (input.accountId === null) {
        await ctx.tx.delete(stockAccountOverride).where(key);
        await ctx.audit({
          action: 'inventory.stockAccount.removed',
          entity: { type: `inventory.${input.appliesTo}`, id: input.appliesToId },
          data: {},
        });
        return null;
      }
      await requireStockSubtype(ctx, input.accountId);
      await ctx.tx
        .insert(stockAccountOverride)
        .values({
          organizationId: ctx.organizationId,
          appliesTo: input.appliesTo,
          appliesToId: input.appliesToId,
          accountId: input.accountId,
        })
        .onConflictDoUpdate({
          target: [
            stockAccountOverride.organizationId,
            stockAccountOverride.appliesTo,
            stockAccountOverride.appliesToId,
          ],
          set: { accountId: input.accountId, updatedAt: new Date() },
        });
      await ctx.audit({
        action: 'inventory.stockAccount.set',
        entity: { type: `inventory.${input.appliesTo}`, id: input.appliesToId },
        data: { accountId: input.accountId },
      });
      return {
        appliesTo: input.appliesTo,
        appliesToId: input.appliesToId,
        accountId: input.accountId,
      };
    },
  }),

  listStockAccounts: defineService({
    input: z.object({}),
    output: z.array(StockAccountOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(_input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(stockAccountOverride)
        .where(eq(stockAccountOverride.organizationId, ctx.organizationId))
        .orderBy(asc(stockAccountOverride.appliesTo), asc(stockAccountOverride.appliesToId));
      return rows.map((r) => ({
        appliesTo: r.appliesTo,
        appliesToId: r.appliesToId,
        accountId: r.accountId,
      }));
    },
  }),

  upsertReason: defineService({
    input: z.object({
      code: z
        .string()
        .trim()
        .regex(/^[a-z0-9_-]{1,32}$/),
      name: z.string().trim().min(1).max(200),
      direction: z.enum(['in', 'out', 'both']),
      account: AccountRefInput.nullable().optional(),
      active: z.boolean().optional(),
    }),
    output: ReasonOutput,
    permission: 'inventory.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const values = {
        name: input.name,
        direction: input.direction,
        account: (input.account ?? null) as Record<string, string> | null,
        active: input.active ?? true,
      };
      const [row] = await ctx.tx
        .insert(adjustmentReason)
        .values({ organizationId: ctx.organizationId, code: input.code, ...values })
        .onConflictDoUpdate({
          target: [adjustmentReason.organizationId, adjustmentReason.code],
          set: { ...values, updatedAt: new Date() },
        })
        .returning();
      if (!row) throw new InventoryInvalid({ reason: 'reason_not_saved' });
      await ctx.audit({
        action: 'inventory.reason.saved',
        entity: { type: 'inventory.reason', id: row.code },
        data: { direction: row.direction },
      });
      return presentReason(row);
    },
  }),

  listReasons: defineService({
    input: z.object({}),
    output: z.array(ReasonOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(_input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(adjustmentReason)
        .where(eq(adjustmentReason.organizationId, ctx.organizationId))
        .orderBy(asc(adjustmentReason.code));
      return rows.map(presentReason);
    },
  }),
};

export async function findReason(ctx: ServiceContext, code: string): Promise<ReasonOutput> {
  const [row] = await ctx.tx
    .select()
    .from(adjustmentReason)
    .where(
      and(eq(adjustmentReason.organizationId, ctx.organizationId), eq(adjustmentReason.code, code)),
    );
  if (!row) throw new InventoryInvalid({ reason: `unknown_reason:${code}` });
  if (!row.active) throw new InventoryInvalid({ reason: `inactive_reason:${code}` });
  return presentReason(row);
}

/** Resolves the GL stock account: item → category chain → location chain. */
export class StockAccountResolver {
  private overrides?: Map<string, string>;
  private categories?: Map<string, string | null>;
  private readonly cache = new Map<string, AccountRef>();

  constructor(private readonly ctx: ServiceContext) {}

  async resolve(itemId: string, categoryId: string | null, locationId: string) {
    const cacheKey = `${itemId}:${locationId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const overrides = await this.loadOverrides();
    let found = overrides.get(`item:${itemId}`);
    if (!found && categoryId) {
      const parents = await this.loadCategories();
      let next: string | null | undefined = categoryId;
      for (let depth = 0; next && depth < 20 && !found; depth++) {
        found = overrides.get(`category:${next}`);
        next = parents.get(next);
      }
    }
    if (!found) {
      for (const loc of await locationChain(this.ctx, locationId)) {
        found = overrides.get(`location:${loc.id}`);
        if (found) break;
      }
    }
    const ref: AccountRef = found ? { id: found } : { mapping: MAPPING_KEYS.stock };
    this.cache.set(cacheKey, ref);
    return ref;
  }

  private async loadOverrides() {
    if (!this.overrides) {
      const rows = await this.ctx.tx
        .select()
        .from(stockAccountOverride)
        .where(eq(stockAccountOverride.organizationId, this.ctx.organizationId));
      this.overrides = new Map(rows.map((r) => [`${r.appliesTo}:${r.appliesToId}`, r.accountId]));
    }
    return this.overrides;
  }

  private async loadCategories() {
    if (!this.categories) {
      const rows = await this.ctx.plugin(itemRef).listCategories({});
      this.categories = new Map(rows.map((c) => [c.id, c.parentId]));
    }
    return this.categories;
  }
}

/** Built-in purposes plus contributed ones; a contribution may not reuse an id. */
export function purposeRegistry(ctx: ServiceContext): Map<string, IssuePurpose> {
  const map = new Map<string, IssuePurpose>();
  for (const p of [...BUILT_IN_PURPOSES, ...ctx.extensions(issuePurposesPoint)]) {
    if (map.has(p.id)) throw new InventoryInvalid({ reason: `duplicate_purpose:${p.id}` });
    map.set(p.id, p);
  }
  return map;
}

export function resolvePurpose(ctx: ServiceContext, id: string): IssuePurpose {
  const purpose = purposeRegistry(ctx).get(id);
  if (!purpose) throw new InventoryInvalid({ reason: `unknown_purpose:${id}` });
  return purpose;
}
