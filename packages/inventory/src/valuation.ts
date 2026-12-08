// SPDX-License-Identifier: MIT
import type { AfterHookRegistration, ServiceContext } from '@counterbook/core';
import { itemRef } from '@counterbook/item';
import { and, desc, eq } from 'drizzle-orm';
import { InventoryValuationLocked } from './model.js';
import { itemHasStock } from './engine.js';
import { itemValuationMethod } from './schema.js';

/** Refuses a valuation change for an item that has stock under another method. */
async function checkItem(ctx: ServiceContext, itemId: string) {
  const [latest] = await ctx.tx
    .select({ method: itemValuationMethod.method })
    .from(itemValuationMethod)
    .where(
      and(
        eq(itemValuationMethod.organizationId, ctx.organizationId),
        eq(itemValuationMethod.itemId, itemId),
      ),
    )
    .orderBy(desc(itemValuationMethod.recordedAt), desc(itemValuationMethod.id))
    .limit(1);
  if (!latest) return;
  const it = await ctx.plugin(itemRef).getItem({ itemId });
  if (it.resolvedValuation === latest.method) return;
  if (await itemHasStock(ctx, itemId)) throw new InventoryValuationLocked({ itemId });
}

async function checkAll(ctx: ServiceContext) {
  const rows = await ctx.tx
    .selectDistinct({ itemId: itemValuationMethod.itemId })
    .from(itemValuationMethod)
    .where(eq(itemValuationMethod.organizationId, ctx.organizationId));
  for (const r of rows) await checkItem(ctx, r.itemId);
}

/**
 * After hooks, not before hooks: the resolved method is only known once the change is made,
 * and a refusal rolls the change back in the same transaction.
 */
export const valuationHooks: AfterHookRegistration[] = [
  {
    target: 'item.updateItem',
    when: 'after',
    async handler({ output }, ctx) {
      await checkItem(ctx, (output as { id: string }).id);
    },
  },
  {
    target: 'item.updateCategory',
    when: 'after',
    handler: async (_args, ctx) => checkAll(ctx),
  },
  {
    target: 'item.setDefaultValuationMethod',
    when: 'after',
    handler: async (_args, ctx) => checkAll(ctx),
  },
];
