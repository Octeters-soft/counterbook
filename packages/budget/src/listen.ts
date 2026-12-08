// SPDX-License-Identifier: MIT
import { defineListener } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { balanceThresholdCrossed, ledgerRef, transactionPosted } from '@counterbook/ledger';
import { and, eq } from 'drizzle-orm';
import { actualSourcesPoint, thresholdCrossed } from './model.js';
import { budgetLine, budgetLineMonitor } from './schema.js';
import { consumeGl } from './services.js';

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Last contribution for a source type wins. Anything else is counted from the GL. */
export function sourceMode(
  ctx: ServiceContext,
  sourceType: string | null,
): 'count' | 'managed' | 'ignore' {
  if (!sourceType) return 'count';
  const match = ctx.extensions(actualSourcesPoint).filter((s) => s.sourceType === sourceType);
  return match.at(-1)?.mode ?? 'count';
}

export const glActuals = defineListener({
  id: 'budget.actuals',
  event: transactionPosted,
  mode: 'sync',
  async handler(event, ctx) {
    if (event.payload.book !== 'gl') return;
    const ledger = ctx.plugin(ledgerRef);
    const tx = await ledger.getTransaction({ id: event.payload.transactionId });
    if (!tx) return;
    let sourceType = textOf(tx.metadata.sourceType);
    if (!sourceType && tx.reversalOfId) {
      const original = await ledger.getTransaction({ id: tx.reversalOfId });
      sourceType = textOf(original?.metadata.sourceType);
    }
    if (sourceMode(ctx, sourceType) !== 'count') return;
    await consumeGl(ctx, tx);
  },
});

/** Re-emits a budget-book monitor crossing while rollup is still in its transaction. */
export const thresholdListener = defineListener({
  id: 'budget.threshold',
  event: balanceThresholdCrossed,
  mode: 'sync',
  async handler(event, ctx) {
    if (event.payload.book !== 'budget') return;
    const [row] = await ctx.tx
      .select()
      .from(budgetLineMonitor)
      .where(
        and(
          eq(budgetLineMonitor.monitorId, event.payload.monitorId),
          eq(budgetLineMonitor.organizationId, ctx.organizationId),
        ),
      );
    if (!row) return;
    const [line] = await ctx.tx
      .select({ budgetId: budgetLine.budgetId })
      .from(budgetLine)
      .where(
        and(eq(budgetLine.id, row.budgetLineId), eq(budgetLine.organizationId, ctx.organizationId)),
      );
    if (!line) return;
    await ctx.emit(thresholdCrossed, {
      budgetId: line.budgetId,
      lineId: row.budgetLineId,
      monitorId: event.payload.monitorId,
      threshold: event.payload.threshold,
      balance: event.payload.balance,
    });
  },
});
