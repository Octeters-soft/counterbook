// SPDX-License-Identifier: MIT
/** Opening stock: `opening` movements and one GL journal per batch. */
import { canonicalJson, Conflict, defineService, integerInput, uuidv7 } from '@counterbook/core';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  insertMovement,
  nextNumber,
  postJournal,
  postRow,
  quantityInStockUnitOf,
  trackedItem,
} from './engine.js';
import type { GlLine } from './engine.js';
import { stockLocation } from './locations.js';
import { InventoryNoCost } from './model.js';
import { openingStockImport } from './schema.js';

const Quantity = z.string().regex(/^\d{1,14}(\.\d{1,12})?$/);

const OpeningInput = z.object({
  batchRef: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  date: z.iso.date(),
  lines: z
    .array(
      z.object({
        locationId: z.uuid(),
        itemId: z.uuid(),
        quantity: Quantity,
        unitId: z.uuid().optional(),
        unitCost: Quantity.optional(),
        value: integerInput().pipe(z.bigint().nonnegative()).optional(),
      }),
    )
    .min(1)
    .max(500),
});

const OpeningOutput = z.object({
  batchRef: z.string(),
  date: z.string(),
  movementIds: z.array(z.string()),
  postedEntryId: z.string().nullable(),
});

export const openingServices = {
  importOpeningStock: defineService({
    input: OpeningInput,
    output: OpeningOutput,
    permission: 'inventory.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = createHash('sha256')
        .update(
          canonicalJson({
            ...input,
            lines: input.lines.map((l) => ({ ...l, value: l.value?.toString() })),
          }),
        )
        .digest('hex');
      const [existing] = await ctx.tx
        .select()
        .from(openingStockImport)
        .where(
          and(
            eq(openingStockImport.organizationId, ctx.organizationId),
            eq(openingStockImport.importReference, input.batchRef),
          ),
        );
      if (existing) {
        if (existing.contentHash !== hash) throw new Conflict({ reason: 'opening batch content' });
        return {
          batchRef: existing.importReference,
          date: existing.postingDate,
          movementIds: existing.movementIds,
          postedEntryId: existing.postedEntryId,
        };
      }
      const byLocation = new Map<string, typeof input.lines>();
      for (const l of input.lines) {
        if (l.unitCost === undefined && l.value === undefined) {
          throw new InventoryNoCost({ itemId: l.itemId });
        }
        byLocation.set(l.locationId, [...(byLocation.get(l.locationId) ?? []), l]);
      }
      const movementIds: string[] = [];
      const gl: GlLine[] = [];
      for (const [locationId, lines] of [...byLocation.entries()].sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        await stockLocation(ctx, locationId);
        const mvLines = [];
        let lineNo = 0;
        for (const l of lines) {
          lineNo += 1;
          const info = await trackedItem(ctx, l.itemId);
          const unitId = l.unitId ?? info.stockUnitId;
          mvLines.push({
            lineNo,
            itemId: l.itemId,
            quantity: l.quantity,
            unitId,
            quantityInStockUnit: await quantityInStockUnitOf(ctx, info, l.quantity, unitId),
            unitCost: l.unitCost ?? null,
            manualValue: l.value ?? null,
          });
        }
        const { row, lines: inserted } = await insertMovement(
          ctx,
          {
            id: uuidv7(),
            kind: 'opening',
            direction: 'in',
            number: await nextNumber(ctx, 'opening', input.date),
            status: 'draft',
            locationId,
            postingDate: input.date,
            sourceType: 'inventory.opening',
            sourceId: input.batchRef,
            description: `Opening stock ${input.batchRef}`,
          },
          mvLines,
        );
        const posted = await postRow(ctx, row, inserted, { skipGl: true });
        movementIds.push(row.id);
        for (const v of posted.valued) {
          gl.push(
            { account: v.stockAccount, amount: v.value, dimensions: v.dimensions },
            { account: { mapping: 'openingBalanceEquity' }, amount: -v.value, dimensions: {} },
          );
        }
      }
      const postedEntryId = await postJournal(ctx, {
        reference: `inventory:opening:${input.batchRef}`,
        date: input.date,
        description: `Opening stock ${input.batchRef}`,
        source: { type: 'inventory.opening', id: input.batchRef },
        lines: gl,
      });
      await ctx.tx.insert(openingStockImport).values({
        organizationId: ctx.organizationId,
        importReference: input.batchRef,
        contentHash: hash,
        postingDate: input.date,
        movementIds,
        postedEntryId,
      });
      await ctx.audit({
        action: 'inventory.opening.imported',
        entity: { type: 'inventory.opening', id: input.batchRef },
        data: { movements: movementIds.length, postedEntryId },
      });
      return { batchRef: input.batchRef, date: input.date, movementIds, postedEntryId };
    },
  }),
};
