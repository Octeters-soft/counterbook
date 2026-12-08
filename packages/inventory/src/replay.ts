// SPDX-License-Identifier: MIT
/**
 * Revaluations and the backdating override. After a backdated movement posts with
 * its own date, the item's history at the location is replayed in (date, posting) order; one
 * revaluation dated today corrects the stock value, each FIFO layer, and the GL of every outflow
 * whose value changed.
 */
import type { AccountRef } from '@counterbook/accounting';
import { uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { StockAccountResolver } from './accounts.js';
import {
  counterLines,
  insertMovement,
  layerLedgerEntries,
  loadLayers,
  loadMovement,
  nextNumber,
  postedLayerEntries,
  postJournal,
  postLedger,
  spreadOverLayers,
  takeFifo,
  todayOf,
  trackedItem,
} from './engine.js';
import type { GlLine, Layer, LayerEntry, LineRow, MovementRow } from './engine.js';
import { findLocation } from './locations.js';
import { InventoryInsufficientStock, InventoryInvalid, inventoryBackdated } from './model.js';
import {
  fifoCostLayer,
  itemValuationMethod,
  movement,
  movementLine,
  transfer,
  backdatedCostAdjustment,
} from './schema.js';
import {
  flowAddress,
  functionalCurrency,
  locAddress,
  lockStock,
  mergeDimensions,
  mulDivHalfEven,
  onHandAt,
  toUnits,
} from './stock.js';

/** Revaluations from the backdating override: their value lives in the corrections instead. */
export const BACKDATE_SOURCE = 'inventory.backdate';
/** Value passed to a transfer's destination by a correction at its source. */
export const TRANSFER_CORRECTION_SOURCE = 'inventory.transferCorrection';

const AVERAGED_OUT = new Set(['issue', 'supplierReturn', 'adjustment', 'wastage', 'transferOut']);

export interface RevaluationItem {
  readonly itemId: string;
  /** Change of the location's value. */
  readonly delta: bigint;
  /** FIFO layer changes (quantity moves between layers sum to zero). */
  readonly layers: readonly LayerEntry[];
  /** Dimensions for the stock-book flow entry. */
  readonly dimensions: Record<string, string>;
}

/** Posts a value-only `revaluation` movement: stock book per item, and the given GL lines. */
export async function postRevaluation(
  ctx: ServiceContext,
  input: {
    readonly id?: string;
    readonly locationId: string;
    readonly date: string;
    readonly source: { type: string; id: string } | null;
    readonly description: string | null;
    readonly offsetAccount?: AccountRef | null;
    readonly items: readonly RevaluationItem[];
    readonly gl: readonly GlLine[];
  },
): Promise<MovementRow> {
  const currency = await functionalCurrency(ctx);
  const id = input.id ?? uuidv7();
  const lines = [];
  let lineNo = 0;
  for (const it of input.items) {
    lineNo += 1;
    const info = await trackedItem(ctx, it.itemId);
    lines.push({
      lineNo,
      itemId: it.itemId,
      quantity: '0',
      unitId: info.stockUnitId,
      quantityInStockUnit: '0',
      manualValue: it.delta,
      dimensions: it.dimensions,
    });
  }
  const { row } = await insertMovement(
    ctx,
    {
      id,
      kind: 'revaluation',
      direction: 'in',
      number: await nextNumber(ctx, 'revaluation', input.date),
      status: 'draft',
      locationId: input.locationId,
      postingDate: input.date,
      offsetAccount: input.offsetAccount ?? null,
      sourceType: input.source?.type ?? null,
      sourceId: input.source?.id ?? null,
      description: input.description,
    },
    lines,
  );
  lineNo = 0;
  for (const it of input.items) {
    lineNo += 1;
    const loc = locAddress(input.locationId, it.itemId);
    await postLedger(ctx, {
      reference: `inventory:movement:${id}:line:${String(lineNo)}`,
      date: input.date,
      entries: [
        { account: loc, asset: currency.asset, amount: it.delta },
        {
          account: flowAddress('revaluation'),
          asset: currency.asset,
          amount: -it.delta,
          dimensions: it.dimensions,
        },
        ...layerLedgerEntries(input.locationId, it.itemId, it.layers, currency.asset),
      ],
      metadata: { movementId: id, lineNo },
      locationId: input.locationId,
      itemId: it.itemId,
    });
    await ctx.tx
      .update(movementLine)
      .set({ value: it.delta })
      .where(and(eq(movementLine.movementId, id), eq(movementLine.lineNo, lineNo)));
  }
  const postedEntryId = await postJournal(ctx, {
    reference: `inventory:movement:${id}`,
    date: input.date,
    description: input.description,
    source: { type: 'inventory.movement', id },
    lines: input.gl,
  });
  const [posted] = await ctx.tx
    .update(movement)
    .set({ status: 'posted', postedEntryId, postedAt: new Date(), version: row.version + 1 })
    .where(eq(movement.id, id))
    .returning();
  await ctx.audit({
    action: 'inventory.movement.posted',
    entity: { type: 'inventory.movement', id },
    data: { kind: 'revaluation', number: row.number, postedEntryId },
  });
  return posted ?? row;
}

interface HistoryLine {
  readonly movementId: string;
  readonly lineNo: number;
  readonly kind: string;
  readonly direction: 'in' | 'out';
  readonly reversalOfId: string | null;
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly units: bigint;
  /** Signed as posted. */
  readonly value: bigint;
  readonly dimensions: Record<string, string>;
}

async function history(ctx: ServiceContext, locationId: string, itemId: string) {
  const [method] = await ctx.tx
    .select({ at: itemValuationMethod.recordedAt })
    .from(itemValuationMethod)
    .where(
      and(
        eq(itemValuationMethod.organizationId, ctx.organizationId),
        eq(itemValuationMethod.itemId, itemId),
      ),
    )
    .orderBy(desc(itemValuationMethod.recordedAt), desc(itemValuationMethod.id))
    .limit(1);
  const rows = await ctx.tx
    .select({
      movementId: movement.id,
      lineNo: movementLine.lineNo,
      kind: movement.kind,
      direction: movement.direction,
      reversalOfId: movement.reversalOfId,
      sourceType: movement.sourceType,
      sourceId: movement.sourceId,
      postedAt: movement.postedAt,
      qty: movementLine.quantityInStockUnit,
      value: movementLine.value,
      dimensions: movementLine.dimensions,
    })
    .from(movementLine)
    .innerJoin(movement, eq(movement.id, movementLine.movementId))
    .where(
      and(
        eq(movement.organizationId, ctx.organizationId),
        eq(movement.locationId, locationId),
        eq(movementLine.itemId, itemId),
        inArray(movement.status, ['posted', 'reversed']),
      ),
    )
    .orderBy(
      asc(movement.postingDate),
      asc(movement.postedAt),
      asc(movement.id),
      asc(movementLine.lineNo),
    );
  const lines: HistoryLine[] = [];
  for (const r of rows) {
    // The stock was zero when the method last changed; what came before does not count.
    if (method && r.postedAt && r.postedAt < method.at) continue;
    if (r.kind === 'revaluation' && r.sourceType === BACKDATE_SOURCE) continue;
    lines.push({
      movementId: r.movementId,
      lineNo: r.lineNo,
      kind: r.kind,
      direction: r.direction,
      reversalOfId: r.reversalOfId,
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      units: toUnits(r.qty, itemId),
      value: r.value ?? 0n,
      dimensions: r.dimensions,
    });
  }
  return lines;
}

async function corrections(ctx: ServiceContext, lines: readonly HistoryLine[]) {
  const ids = [...new Set(lines.map((l) => l.movementId))];
  const out = new Map<string, bigint>();
  if (!ids.length) return out;
  const rows = await ctx.tx
    .select({
      movementId: backdatedCostAdjustment.movementId,
      lineNo: backdatedCostAdjustment.lineNo,
      total: sql<string>`sum(${backdatedCostAdjustment.valueChange})`,
    })
    .from(backdatedCostAdjustment)
    .where(inArray(backdatedCostAdjustment.movementId, ids))
    .groupBy(backdatedCostAdjustment.movementId, backdatedCostAdjustment.lineNo);
  for (const r of rows) out.set(`${r.movementId}:${String(r.lineNo)}`, BigInt(r.total));
  return out;
}

const key = (l: { movementId: string; lineNo: number }) => `${l.movementId}:${String(l.lineNo)}`;

function conflict(locationId: string, itemId: string): never {
  throw new InventoryInsufficientStock({ locationId, itemId });
}

/** Replays a moving-average history: the value each averaged outflow should have had. */
function replayAverage(lines: readonly HistoryLine[], locationId: string, itemId: string) {
  let u = 0n;
  let v = 0n;
  const replayed = new Map<string, bigint>();
  for (const h of lines) {
    if (h.kind === 'revaluation') v += h.value;
    else if (h.direction === 'in') {
      u += h.units;
      v += h.value;
    } else {
      if (h.units > u) conflict(locationId, itemId);
      if (AVERAGED_OUT.has(h.kind) && !h.reversalOfId) {
        const val = h.units === u ? v : mulDivHalfEven(v, h.units, u);
        replayed.set(key(h), val);
        v -= val;
      } else {
        v += h.value;
      }
      u -= h.units;
    }
    if (u === 0n) v = 0n;
    if (v < 0n) conflict(locationId, itemId);
  }
  return { units: u, value: v, replayed };
}

interface SimLayer extends Layer {
  readonly rank: number;
}

/** Replays a FIFO history: replayed outflow values and the final state of every layer. */
async function replayFifo(
  ctx: ServiceContext,
  lines: readonly HistoryLine[],
  locationId: string,
  itemId: string,
  valueAsset: string,
) {
  const layerRows = await ctx.tx
    .select({
      id: fifoCostLayer.id,
      movementId: fifoCostLayer.movementId,
      lineNo: fifoCostLayer.lineNo,
      date: fifoCostLayer.effectiveDate,
      seq: fifoCostLayer.sequenceNo,
    })
    .from(fifoCostLayer)
    .where(
      and(
        eq(fifoCostLayer.organizationId, ctx.organizationId),
        eq(fifoCostLayer.locationId, locationId),
        eq(fifoCostLayer.itemId, itemId),
      ),
    )
    .orderBy(asc(fifoCostLayer.effectiveDate), asc(fifoCostLayer.sequenceNo));
  const bySource = new Map(layerRows.map((r, i) => [key(r), { ...r, rank: i }]));
  const sim = new Map<string, SimLayer>();
  const open = (): SimLayer[] => [...sim.values()].sort((a, b) => a.rank - b.rank);
  const apply = async (h: HistoryLine) => {
    for (const e of await postedLayerEntries(ctx, h.movementId, h.lineNo, valueAsset)) {
      const rank = layerRows.findIndex((r) => r.id === e.layerId);
      const layer = sim.get(e.layerId) ?? {
        id: e.layerId,
        date: layerRows[rank]?.date ?? '',
        seq: layerRows[rank]?.seq ?? 0n,
        rank,
        units: 0n,
        value: 0n,
      };
      layer.units += e.units;
      layer.value += e.value;
      if (layer.units < 0n || layer.value < 0n) conflict(locationId, itemId);
      sim.set(layer.id, layer);
    }
  };
  const replayed = new Map<string, bigint>();
  for (const h of lines) {
    const source = bySource.get(key(h));
    if (h.kind === 'revaluation') await apply(h);
    else if (h.direction === 'in') {
      if (source) {
        sim.set(source.id, {
          id: source.id,
          date: source.date,
          seq: source.seq,
          rank: source.rank,
          units: h.units,
          value: h.value,
        });
      } else await apply(h);
    } else if (AVERAGED_OUT.has(h.kind) && !h.reversalOfId) {
      const taken = takeFifo(open(), h.units);
      if (!taken) conflict(locationId, itemId);
      replayed.set(key(h), -taken.reduce((t, e) => t + e.value, 0n));
    } else await apply(h);
  }
  return { layers: sim, replayed };
}

/** Today's correction after a backdated movement for one item. */
export async function correctBackdated(ctx: ServiceContext, mv: MovementRow, itemId: string) {
  const currency = await functionalCurrency(ctx);
  const locationId = mv.locationId;
  const lines = await history(ctx, locationId, itemId);
  const corr = await corrections(ctx, lines);
  const info = await trackedItem(ctx, itemId);
  const fifo = info.method === 'fifo';
  const current = await onHandAt(ctx, locationId, itemId, currency.asset);
  let locDelta: bigint;
  let layerEntries: LayerEntry[] = [];
  let replayed: Map<string, bigint>;
  if (fifo) {
    const r = await replayFifo(ctx, lines, locationId, itemId, currency.asset);
    replayed = r.replayed;
    const actual = new Map(
      (await loadLayers(ctx, locationId, itemId, currency.asset)).map((l) => [l.id, l]),
    );
    const ids = new Set([...actual.keys(), ...r.layers.keys()]);
    for (const id of ids) {
      const a = actual.get(id) ?? { units: 0n, value: 0n };
      const s = r.layers.get(id) ?? { units: 0n, value: 0n };
      if (s.units !== a.units || s.value !== a.value) {
        layerEntries.push({ layerId: id, units: s.units - a.units, value: s.value - a.value });
      }
    }
    layerEntries = layerEntries.sort((a, b) => (a.layerId < b.layerId ? -1 : 1));
    if (layerEntries.reduce((t, e) => t + e.units, 0n) !== 0n) conflict(locationId, itemId);
    locDelta = layerEntries.reduce((t, e) => t + e.value, 0n);
  } else {
    const r = replayAverage(lines, locationId, itemId);
    if (r.units !== current.units) conflict(locationId, itemId);
    replayed = r.replayed;
    locDelta = r.value - current.value;
  }
  // Each outflow's correction: replayed − (posted + earlier corrections). More cost out is +.
  const deltas: { line: HistoryLine; delta: bigint }[] = [];
  for (const h of lines) {
    const target = replayed.get(key(h));
    if (target === undefined) continue;
    const effective = -h.value + (corr.get(key(h)) ?? 0n);
    if (target !== effective) deltas.push({ line: h, delta: target - effective });
  }
  if (locDelta === 0n && deltas.length === 0 && layerEntries.length === 0) return;

  const location = await findLocation(ctx, locationId);
  const resolver = new StockAccountResolver(ctx);
  const stockAccount = await resolver.resolve(itemId, info.categoryId, locationId);
  const dims = mergeDimensions(location.dimensions, mv.dimensions);
  const gl: GlLine[] = [{ account: stockAccount, amount: locDelta, dimensions: dims }];
  const date = await todayOf(ctx);
  let counted = 0n;
  const destinations: { transferId: string; delta: bigint }[] = [];
  for (const { line, delta } of deltas) {
    counted += delta;
    const { row: outflow } = await loadMovement(ctx, line.movementId);
    if (outflow.kind === 'transferOut') {
      destinations.push({ transferId: outflow.sourceId ?? '', delta });
      continue;
    }
    const counter = await counterLines(ctx, outflow, outflow, [
      {
        line: { itemId, quantityInStockUnit: '0' } as LineRow,
        value: delta < 0n ? -delta : delta,
        dimensions: line.dimensions,
      },
    ]);
    gl.push(...counter.map((l) => (delta < 0n ? { ...l, amount: -l.amount } : l)));
  }
  for (const d of destinations) {
    gl.push(...(await passToDestination(ctx, d.transferId, itemId, d.delta, date)));
  }
  // Whatever the outflows do not explain (a swept residue) goes to rounding.
  const remainder = -(locDelta + counted);
  if (remainder !== 0n)
    gl.push({ account: { mapping: 'rounding' }, amount: remainder, dimensions: dims });

  const revaluation = await postRevaluation(ctx, {
    locationId,
    date,
    source: { type: BACKDATE_SOURCE, id: mv.id },
    description: `Backdating correction for ${mv.number ?? mv.id}`,
    items: [{ itemId, delta: locDelta, layers: layerEntries, dimensions: dims }],
    gl,
  });
  if (deltas.length) {
    await ctx.tx.insert(backdatedCostAdjustment).values(
      deltas.map(({ line, delta }) => ({
        id: uuidv7(),
        organizationId: ctx.organizationId,
        revaluationId: revaluation.id,
        movementId: line.movementId,
        lineNo: line.lineNo,
        valueChange: delta,
      })),
    );
  }
  await ctx.audit({
    action: 'inventory.stock.backdated',
    entity: { type: 'inventory.movement', id: mv.id },
    data: {
      itemId,
      replayed: lines.length,
      revaluationId: revaluation.id,
      locDelta: locDelta.toString(),
      corrections: deltas.map((d) => ({
        movementId: d.line.movementId,
        lineNo: d.line.lineNo,
        delta: d.delta.toString(),
      })),
    },
  });
  await ctx.emit(inventoryBackdated, {
    movementId: mv.id,
    locationId,
    itemId,
    revaluationId: revaluation.id,
    value: locDelta.toString(),
  });
}

/**
 * A later transfer out passes its correction to the destination as value added today; the
 * destination's own history is not replayed. Returns the source journal's
 * counter line.
 */
async function passToDestination(
  ctx: ServiceContext,
  transferId: string,
  itemId: string,
  delta: bigint,
  date: string,
): Promise<GlLine[]> {
  const [t] = await ctx.tx
    .select()
    .from(transfer)
    .where(and(eq(transfer.organizationId, ctx.organizationId), eq(transfer.id, transferId)));
  if (t?.status !== 'received') throw new InventoryInvalid({ reason: 'backdate_open_transfer' });
  const currency = await functionalCurrency(ctx);
  await lockStock(ctx, t.toLocationId, itemId);
  const dest = await onHandAt(ctx, t.toLocationId, itemId, currency.asset);
  const info = await trackedItem(ctx, itemId);
  const location = await findLocation(ctx, t.toLocationId);
  const dims = mergeDimensions(location.dimensions, t.dimensions);
  if (dest.units === 0n || dest.value + delta < 0n) {
    // Nothing left to carry it: the source's correction goes to rounding.
    return [{ account: { mapping: 'rounding' }, amount: delta, dimensions: dims }];
  }
  const destAccount = await new StockAccountResolver(ctx).resolve(
    itemId,
    info.categoryId,
    t.toLocationId,
  );
  const layers =
    info.method === 'fifo'
      ? spreadOverLayers(await loadLayers(ctx, t.toLocationId, itemId, currency.asset), delta)
      : [];
  await postRevaluation(ctx, {
    locationId: t.toLocationId,
    date,
    source: { type: TRANSFER_CORRECTION_SOURCE, id: transferId },
    description: `Correction passed on by transfer ${t.number ?? t.id}`,
    items: [{ itemId, delta, layers, dimensions: dims }],
    gl: [],
  });
  return [{ account: destAccount, amount: delta, dimensions: dims }];
}
