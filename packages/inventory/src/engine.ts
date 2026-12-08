// SPDX-License-Identifier: MIT
/**
 * The posting engine: values movement lines by moving average or FIFO under
 * the item locks, posts one stock-book transaction per line and one GL journal per movement.
 * Every document (movements, transfers, counts, opening stock) posts through `postRow`.
 */
import { accountingRef } from '@counterbook/accounting';
import type { AccountRef } from '@counterbook/accounting';
import { uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { itemRef } from '@counterbook/item';
import { clockPoint, LedgerBoundsExceeded, ledgerRef } from '@counterbook/ledger';
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { AccountRefInput, findReason, resolvePurpose, StockAccountResolver } from './accounts.js';
import { stockLocation } from './locations.js';
import {
  InventoryInsufficientStock,
  InventoryInvalid,
  InventoryItemNotTracked,
  InventoryMovementNotFound,
  InventoryNoCost,
  InventoryValuationLocked,
  InventoryValuationUnsupported,
  MAPPING_KEYS,
  movementPosted,
  StockBackdated,
} from './model.js';
import type { CounterLine } from './model.js';
import { correctBackdated } from './replay.js';
import { fulfilReservation } from './reservations.js';
import {
  fifoCostLayer,
  itemValuationMethod,
  MOVEMENT_KINDS,
  MOVEMENT_STATUSES,
  movement,
  movementLine,
} from './schema.js';
import type { MovementKind } from './schema.js';
import {
  flowAddress,
  fromUnits,
  functionalCurrency,
  latestMovementDate,
  layerAddress,
  layersAddress,
  locAddress,
  lockStock,
  mergeDimensions,
  mulDivHalfEven,
  onHandAt,
  qtyAsset,
  STOCK_BOOK,
  toUnits,
  valueOf,
} from './stock.js';
import type { Currency } from './stock.js';

export type MovementRow = typeof movement.$inferSelect;
export type LineRow = typeof movementLine.$inferSelect;
export type Method = 'movingAverage' | 'fifo';

export const DIRECTION: Record<MovementKind, 'in' | 'out' | null> = {
  receipt: 'in',
  issue: 'out',
  return: 'in',
  supplierReturn: 'out',
  adjustment: null,
  wastage: 'out',
  opening: 'in',
  revaluation: null,
  transferOut: 'out',
  transferIn: 'in',
};

/** The stock-book counter per kind: a return comes back from `issue`. */
export const FLOW: Record<MovementKind, string> = {
  receipt: 'receipt',
  issue: 'issue',
  return: 'issue',
  supplierReturn: 'receipt',
  adjustment: 'adjustment',
  wastage: 'wastage',
  opening: 'opening',
  revaluation: 'revaluation',
  transferOut: 'transfer',
  transferIn: 'transfer',
};

export const MovementLineOutput = z.object({
  lineNo: z.number().int(),
  itemId: z.string(),
  quantity: z.string(),
  unitId: z.string(),
  quantityInStockUnit: z.string(),
  unitCost: z.string().nullable(),
  value: z.bigint().nullable(),
  reservationId: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
});

export const MovementOutput = z.object({
  id: z.string(),
  kind: z.enum(MOVEMENT_KINDS),
  direction: z.enum(['in', 'out']),
  number: z.string().nullable(),
  status: z.enum(MOVEMENT_STATUSES),
  holdReason: z.string().nullable(),
  locationId: z.string(),
  postingDate: z.string(),
  purpose: z.string().nullable(),
  reasonCode: z.string().nullable(),
  offsetAccount: AccountRefInput.nullable(),
  returnedMovementId: z.string().nullable(),
  reversalOfId: z.string().nullable(),
  backdated: z.boolean(),
  dimensions: z.record(z.string(), z.string()),
  source: z.object({ type: z.string(), id: z.string() }).nullable(),
  description: z.string().nullable(),
  postedEntryId: z.string().nullable(),
  value: z.bigint().nullable(),
  lines: z.array(MovementLineOutput),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  version: z.number().int(),
});
export type MovementOutput = z.output<typeof MovementOutput>;

export function present(row: MovementRow, lines: readonly LineRow[]): MovementOutput {
  const posted = lines.every((l) => l.value !== null);
  return {
    id: row.id,
    kind: row.kind,
    direction: row.direction,
    number: row.number,
    status: row.status,
    holdReason: row.holdReason,
    locationId: row.locationId,
    postingDate: row.postingDate,
    purpose: row.purpose,
    reasonCode: row.reasonCode,
    offsetAccount: (row.offsetAccount as AccountRef | null) ?? null,
    returnedMovementId: row.returnedMovementId,
    reversalOfId: row.reversalOfId,
    backdated: row.isBackdated,
    dimensions: row.dimensions,
    source: row.sourceType && row.sourceId ? { type: row.sourceType, id: row.sourceId } : null,
    description: row.description,
    postedEntryId: row.postedEntryId,
    value: posted && lines.length ? lines.reduce((s, l) => s + (l.value ?? 0n), 0n) : null,
    lines: lines.map((l) => ({
      lineNo: l.lineNo,
      itemId: l.itemId,
      quantity: new Decimal(l.quantity).toFixed(6),
      unitId: l.unitId,
      quantityInStockUnit: new Decimal(l.quantityInStockUnit).toFixed(6),
      unitCost: l.unitCost === null ? null : new Decimal(l.unitCost).toString(),
      value: l.value,
      reservationId: l.reservationId,
      dimensions: l.dimensions,
      customFields: l.customFields,
    })),
    customFields: row.customFields,
    version: row.version,
  };
}

export async function loadMovement(ctx: ServiceContext, id: string, lock = false) {
  const q = ctx.tx
    .select()
    .from(movement)
    .where(and(eq(movement.organizationId, ctx.organizationId), eq(movement.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new InventoryMovementNotFound({ movementId: id });
  const lines = await ctx.tx
    .select()
    .from(movementLine)
    .where(eq(movementLine.movementId, id))
    .orderBy(asc(movementLine.lineNo));
  return { row, lines };
}

/** The next number in a series; `{FY}` is the fiscal year's code (else the calendar year). */
export async function nextNumber(ctx: ServiceContext, series: string, date: string) {
  const years = await ctx.plugin(accountingRef).listFiscalYears({});
  const fy = years.find((y) => y.startDate <= date && date <= y.endDate);
  return ctx.numbering.next(`inventory.${series}`, {
    date,
    tokens: { FY: fy?.code ?? date.slice(0, 4) },
  });
}

/** The organization's current date, from the last `ledger.clock` contribution. */
export async function todayOf(ctx: ServiceContext): Promise<string> {
  const clock = ctx.extensions(clockPoint).at(-1);
  if (clock) return clock.today(ctx);
  return new Date().toISOString().slice(0, 10);
}

export interface ItemInfo {
  readonly id: string;
  readonly categoryId: string | null;
  readonly stockUnitId: string;
  readonly method: string;
}

export async function trackedItem(ctx: ServiceContext, itemId: string): Promise<ItemInfo> {
  const it = await ctx.plugin(itemRef).getItem({ itemId });
  if (!it.tracked || !it.stockUnitId) throw new InventoryItemNotTracked({ itemId });
  return {
    id: it.id,
    categoryId: it.categoryId,
    stockUnitId: it.stockUnitId,
    method: it.resolvedValuation,
  };
}

/** A decimal quantity in any unit → the stock unit, with the six-decimal check. */
export async function quantityInStockUnitOf(
  ctx: ServiceContext,
  info: ItemInfo,
  quantity: string,
  unitId: string,
): Promise<string> {
  const converted =
    unitId === info.stockUnitId
      ? quantity
      : (
          await ctx.plugin(itemRef).convert({
            itemId: info.id,
            quantity,
            fromUnitId: unitId,
            toUnitId: info.stockUnitId,
          })
        ).quantity;
  if (toUnits(converted, info.id) <= 0n) throw new InventoryInvalid({ reason: 'quantity' });
  return new Decimal(converted).toFixed(6);
}

export function refKey(ref: AccountRef): string {
  return 'id' in ref ? `id:${ref.id}` : 'code' in ref ? `code:${ref.code}` : `map:${ref.mapping}`;
}

export async function itemHasStock(ctx: ServiceContext, itemId: string): Promise<boolean> {
  const rows = await ctx.plugin(ledgerRef).balances({
    book: STOCK_BOOK,
    accountPrefix: 'stock:loc:',
    asset: qtyAsset(itemId),
    nonZero: true,
  });
  return rows.some((r) => r.posted !== 0n);
}

/** The method in use, recorded on the first movement; a change needs the item out of stock. */
export async function methodInUse(ctx: ServiceContext, info: ItemInfo): Promise<Method> {
  if (info.method !== 'movingAverage' && info.method !== 'fifo') {
    throw new InventoryValuationUnsupported({ itemId: info.id, method: info.method });
  }
  const [latest] = await ctx.tx
    .select({ method: itemValuationMethod.method })
    .from(itemValuationMethod)
    .where(
      and(
        eq(itemValuationMethod.organizationId, ctx.organizationId),
        eq(itemValuationMethod.itemId, info.id),
      ),
    )
    .orderBy(desc(itemValuationMethod.recordedAt), desc(itemValuationMethod.id))
    .limit(1);
  if (latest?.method === info.method) return info.method;
  if (latest && (await itemHasStock(ctx, info.id))) {
    throw new InventoryValuationLocked({ itemId: info.id });
  }
  await ctx.tx.insert(itemValuationMethod).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    itemId: info.id,
    method: info.method,
  });
  return info.method;
}

// ---------------------------------------------------------------------------------------------
// FIFO layers

export interface Layer {
  readonly id: string;
  readonly date: string;
  readonly seq: bigint;
  units: bigint;
  value: bigint;
}

/** One layer's change in a line: positive into the layer, negative out of it. */
export interface LayerEntry {
  readonly layerId: string;
  readonly units: bigint;
  readonly value: bigint;
}

/** The open layers of an item at a location, oldest first, with their ledger balances. */
export async function loadLayers(
  ctx: ServiceContext,
  locationId: string,
  itemId: string,
  valueAsset: string,
): Promise<Layer[]> {
  const rows = await ctx.tx
    .select({
      id: fifoCostLayer.id,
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
  if (!rows.length) return [];
  const balances = await ctx.plugin(ledgerRef).balances({
    book: STOCK_BOOK,
    accountPrefix: `stock:layer:${locationId}:${itemId}:`,
    nonZero: true,
  });
  const qty = qtyAsset(itemId);
  const byId = new Map<string, { units: bigint; value: bigint }>();
  for (const b of balances) {
    const id = b.account.split(':').at(-1) ?? '';
    const cur = byId.get(id) ?? { units: 0n, value: 0n };
    if (b.asset === qty) cur.units += b.posted;
    else if (b.asset === valueAsset) cur.value += b.posted;
    byId.set(id, cur);
  }
  return rows
    .map((r) => ({
      id: r.id,
      date: r.date,
      seq: r.seq,
      ...(byId.get(r.id) ?? { units: 0n, value: 0n }),
    }))
    .filter((l) => l.units !== 0n || l.value !== 0n);
}

/** Takes `units` from the oldest layers. Mutates `layers`. */
export function takeFifo(layers: Layer[], units: bigint): LayerEntry[] | null {
  const out: LayerEntry[] = [];
  let need = units;
  for (const layer of layers) {
    if (need === 0n) break;
    if (layer.units <= 0n) continue;
    const take = layer.units < need ? layer.units : need;
    const value =
      take === layer.units ? layer.value : mulDivHalfEven(layer.value, take, layer.units);
    layer.units -= take;
    layer.value -= value;
    need -= take;
    out.push({ layerId: layer.id, units: -take, value: -value });
  }
  return need === 0n ? out : null;
}

/** Spreads a value change over open layers by quantity; the last layer takes the remainder. */
export function spreadOverLayers(layers: Layer[], delta: bigint): LayerEntry[] {
  const open = layers.filter((l) => l.units > 0n);
  const total = open.reduce((s, l) => s + l.units, 0n);
  if (total === 0n) return [];
  const out: LayerEntry[] = [];
  let left = delta;
  open.forEach((layer, i) => {
    const part = i === open.length - 1 ? left : mulDivHalfEven(delta, layer.units, total);
    left -= part;
    layer.value += part;
    if (part !== 0n) out.push({ layerId: layer.id, units: 0n, value: part });
  });
  return out;
}

async function openLayer(
  ctx: ServiceContext,
  row: MovementRow,
  line: LineRow,
  units: bigint,
  value: bigint,
): Promise<Layer> {
  const id = uuidv7();
  const unitCost = new Decimal(value.toString()).div(new Decimal(units.toString()));
  const [inserted] = await ctx.tx
    .insert(fifoCostLayer)
    .values({
      id,
      organizationId: ctx.organizationId,
      locationId: row.locationId,
      itemId: line.itemId,
      effectiveDate: row.postingDate,
      movementId: row.id,
      lineNo: line.lineNo,
      // Per scaled unit; reports convert it.
      unitCost: unitCost.toDecimalPlaces(12, Decimal.ROUND_HALF_EVEN).toFixed(12),
    })
    .returning({ seq: fifoCostLayer.sequenceNo });
  return { id, date: row.postingDate, seq: inserted?.seq ?? 0n, units, value };
}

/** The layer entries of a posted line, from its stock-book transaction. */
export async function postedLayerEntries(
  ctx: ServiceContext,
  movementId: string,
  lineNo: number,
  valueAsset: string,
): Promise<LayerEntry[]> {
  const t = await ctx.plugin(ledgerRef).getTransactionByReference({
    book: STOCK_BOOK,
    reference: lineReference(movementId, lineNo),
  });
  const byLayer = new Map<string, { units: bigint; value: bigint }>();
  for (const e of t?.entries ?? []) {
    if (!e.account.startsWith('stock:layer:')) continue;
    const id = e.account.split(':').at(-1) ?? '';
    const cur = byLayer.get(id) ?? { units: 0n, value: 0n };
    if (e.asset === valueAsset) cur.value += e.amount;
    else cur.units += e.amount;
    byLayer.set(id, cur);
  }
  return [...byLayer.entries()].map(([layerId, v]) => ({ layerId, ...v }));
}

export function lineReference(movementId: string, lineNo: number): string {
  return `inventory:movement:${movementId}:line:${String(lineNo)}`;
}

// ---------------------------------------------------------------------------------------------
// Valuation

export interface Valued {
  readonly line: LineRow;
  readonly units: bigint;
  /** Unsigned value of the line. */
  readonly value: bigint;
  readonly dimensions: Record<string, string>;
  readonly stockAccount: AccountRef;
  readonly layers: readonly LayerEntry[];
  /** Value left at the location when its quantity reached zero, swept to `rounding`. */
  readonly residue: bigint;
}

export interface ItemState {
  units: bigint;
  value: bigint;
  method: Method;
  layers: Layer[];
}

export interface PostOptions {
  /** The movement whose counter accounts apply (a reversal's original). */
  readonly basis?: MovementRow;
  /** Fixed unsigned values per line. */
  readonly given?: ReadonlyMap<number, bigint>;
  /** Explicit FIFO layer entries per line (a reversal mirrors its original's). */
  readonly layerEntries?: ReadonlyMap<number, readonly LayerEntry[]>;
  /** The stock-book counter instead of the kind's flow account (transfers use transit). */
  readonly counterAddress?: string;
  /** Builds the GL lines other than the residue; the default is stock against the counter. */
  readonly gl?: (valued: readonly Valued[]) => Promise<GlLine[]>;
  /** The caller posts the journal (opening stock posts one per batch). */
  readonly skipGl?: boolean;
  /** Skips the backdating check (internal corrections dated today). */
  readonly skipBackdateCheck?: boolean;
}

async function valueLines(
  ctx: ServiceContext,
  row: MovementRow,
  lines: readonly LineRow[],
  currency: Currency,
  opts: PostOptions,
): Promise<{ valued: Valued[]; backdated: string[] }> {
  const location = await stockLocation(ctx, row.locationId);
  const items = new Map<string, ItemInfo>();
  for (const line of lines) {
    if (!items.has(line.itemId)) items.set(line.itemId, await trackedItem(ctx, line.itemId));
  }
  const itemIds = [...items.keys()].sort();
  for (const itemId of itemIds) await lockStock(ctx, row.locationId, itemId);
  const state = new Map<string, ItemState>();
  const backdated: string[] = [];
  for (const itemId of itemIds) {
    const info = items.get(itemId);
    if (!info) continue;
    const method = await methodInUse(ctx, info);
    if (!opts.skipBackdateCheck) {
      const latest = await latestMovementDate(ctx, row.locationId, itemId);
      if (latest && row.postingDate < latest) {
        if (!(await ctx.can('inventory.backdate'))) {
          throw new StockBackdated({ locationId: row.locationId, itemId, latest });
        }
        backdated.push(itemId);
      }
    }
    const onHand = await onHandAt(ctx, row.locationId, itemId, currency.asset);
    state.set(itemId, {
      units: onHand.units,
      value: onHand.value,
      method,
      layers:
        method === 'fifo' ? await loadLayers(ctx, row.locationId, itemId, currency.asset) : [],
    });
  }
  const returnValues =
    row.returnedMovementId && row.direction === 'in' && !opts.given
      ? await returnBasis(ctx, row)
      : undefined;
  const resolver = new StockAccountResolver(ctx);
  const out: Valued[] = [];
  for (const line of lines) {
    const units = toUnits(line.quantityInStockUnit, line.itemId);
    const s = state.get(line.itemId);
    if (!s) continue;
    const insufficient = () =>
      new InventoryInsufficientStock({ locationId: row.locationId, itemId: line.itemId });
    let value: bigint;
    let layers: LayerEntry[] = [];
    const fixed = opts.given?.get(line.lineNo);
    const explicit = opts.layerEntries?.get(line.lineNo);
    if (row.direction === 'in') {
      if (fixed !== undefined) value = fixed;
      else if (line.manualValue !== null) value = line.manualValue;
      else if (line.unitCost !== null) {
        value = valueOf(line.quantityInStockUnit, line.unitCost, currency.precision);
      } else if (returnValues) {
        value = returnValues(line.itemId, units);
      } else if (s.units > 0n) {
        value = mulDivHalfEven(s.value, units, s.units);
      } else {
        throw new InventoryNoCost({ itemId: line.itemId });
      }
      if (s.method === 'fifo') {
        if (explicit) {
          layers = [...explicit];
          for (const e of explicit) {
            const layer = s.layers.find((l) => l.id === e.layerId);
            if (layer) {
              layer.units += e.units;
              layer.value += e.value;
            }
          }
        } else {
          const layer = await openLayer(ctx, row, line, units, value);
          s.layers.push(layer);
          layers = [{ layerId: layer.id, units, value }];
        }
      }
      s.units += units;
      s.value += value;
    } else {
      if (units > s.units) throw insufficient();
      if (s.method === 'fifo') {
        if (explicit) {
          layers = [...explicit];
          for (const e of explicit) {
            const layer = s.layers.find((l) => l.id === e.layerId);
            if (!layer || layer.units + e.units < 0n || layer.value + e.value < 0n) {
              throw insufficient();
            }
            layer.units += e.units;
            layer.value += e.value;
          }
          value = -explicit.reduce((t, e) => t + e.value, 0n);
        } else {
          const taken = takeFifo(s.layers, units);
          if (!taken) throw insufficient();
          layers = taken;
          value = -taken.reduce((t, e) => t + e.value, 0n);
        }
      } else if (fixed !== undefined) {
        value = fixed;
      } else {
        value = units === s.units ? s.value : mulDivHalfEven(s.value, units, s.units);
      }
      s.units -= units;
      s.value -= value;
    }
    // A fixed value can leave value with no quantity: sweep it so the books keep reconciling.
    let residue = 0n;
    if (s.units === 0n && s.value !== 0n) {
      residue = s.value;
      s.value = 0n;
    }
    const info = items.get(line.itemId);
    out.push({
      line,
      units,
      value,
      dimensions: mergeDimensions(location.dimensions, row.dimensions, line.dimensions),
      stockAccount: await resolver.resolve(line.itemId, info?.categoryId ?? null, row.locationId),
      layers,
      residue,
    });
  }
  return { valued: out, backdated };
}

/** A return comes back at the original issue's value per unit, up to what is still out. */
async function returnBasis(ctx: ServiceContext, row: MovementRow) {
  const orig = await loadMovement(ctx, row.returnedMovementId ?? '');
  const issued = new Map<string, { units: bigint; value: bigint }>();
  for (const l of orig.lines) {
    const prev = issued.get(l.itemId) ?? { units: 0n, value: 0n };
    issued.set(l.itemId, {
      units: prev.units + toUnits(l.quantityInStockUnit, l.itemId),
      // Issue lines store negative values; the return brings back their magnitude.
      value: prev.value - (l.value ?? 0n),
    });
  }
  // Earlier posted returns of the same issue reduce what can still come back.
  const earlier = await ctx.tx
    .select({ itemId: movementLine.itemId, qty: movementLine.quantityInStockUnit })
    .from(movementLine)
    .innerJoin(movement, eq(movement.id, movementLine.movementId))
    .where(
      and(
        eq(movement.organizationId, ctx.organizationId),
        eq(movement.returnedMovementId, orig.row.id),
        // A reversed return gave its quantity back, and its reversal (direction out) too.
        eq(movement.direction, 'in'),
        eq(movement.status, 'posted'),
      ),
    );
  const returned = new Map<string, bigint>();
  for (const e of earlier) {
    returned.set(e.itemId, (returned.get(e.itemId) ?? 0n) + toUnits(e.qty, e.itemId));
  }
  return (itemId: string, units: bigint): bigint => {
    const base = issued.get(itemId);
    const done = returned.get(itemId) ?? 0n;
    if (!base || done + units > base.units) {
      throw new InventoryInvalid({ reason: 'return_exceeds_issue' });
    }
    returned.set(itemId, done + units);
    return mulDivHalfEven(base.value, units, base.units);
  };
}

export async function postLedger(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    entries: {
      account: string;
      asset: string;
      amount: bigint;
      dimensions?: Record<string, string>;
    }[];
    metadata: Record<string, unknown>;
    locationId: string;
    itemId: string;
  },
) {
  const entries = input.entries.filter((e) => e.amount !== 0n);
  if (entries.length < 2) return;
  try {
    await ctx.plugin(ledgerRef).post({
      book: STOCK_BOOK,
      reference: input.reference,
      effectiveDate: input.date,
      entries,
      metadata: input.metadata,
    });
  } catch (err) {
    if (LedgerBoundsExceeded.is(err)) {
      throw new InventoryInsufficientStock(
        { locationId: input.locationId, itemId: input.itemId },
        { cause: err },
      );
    }
    throw err;
  }
}

/** Layer entries against the layers' memo contra, for both assets. */
export function layerLedgerEntries(
  locationId: string,
  itemId: string,
  layers: readonly LayerEntry[],
  valueAsset: string,
) {
  const q = qtyAsset(itemId);
  const contra = layersAddress(locationId, itemId);
  return layers.flatMap((e) => {
    const account = layerAddress(locationId, itemId, e.layerId);
    return [
      { account, asset: q, amount: e.units },
      { account: contra, asset: q, amount: -e.units },
      { account, asset: valueAsset, amount: e.value },
      { account: contra, asset: valueAsset, amount: -e.value },
    ];
  });
}

async function postStockBook(
  ctx: ServiceContext,
  row: MovementRow,
  v: Valued,
  asset: string,
  counterAddress: string,
) {
  const sign = row.direction === 'in' ? 1n : -1n;
  const loc = locAddress(row.locationId, v.line.itemId);
  const q = qtyAsset(v.line.itemId);
  const entries = [
    { account: loc, asset: q, amount: sign * v.units },
    { account: counterAddress, asset: q, amount: -sign * v.units, dimensions: v.dimensions },
    { account: loc, asset, amount: sign * v.value },
    { account: counterAddress, asset, amount: -sign * v.value, dimensions: v.dimensions },
    { account: loc, asset, amount: -v.residue },
    { account: flowAddress('revaluation'), asset, amount: v.residue, dimensions: v.dimensions },
    ...layerLedgerEntries(row.locationId, v.line.itemId, v.layers, asset),
  ];
  if (entries.filter((e) => e.amount !== 0n).length > 1000) {
    throw new InventoryInvalid({ reason: 'too_many_layers' });
  }
  await postLedger(ctx, {
    reference: lineReference(row.id, v.line.lineNo),
    date: row.postingDate,
    entries,
    metadata: { movementId: row.id, lineNo: v.line.lineNo },
    locationId: row.locationId,
    itemId: v.line.itemId,
  });
}

// ---------------------------------------------------------------------------------------------
// GL

export interface GlLine {
  account: AccountRef;
  amount: bigint;
  dimensions: Record<string, string>;
}

/**
 * The counter side for `basis` (the movement whose accounts apply; for a reversal or a
 * backdating correction, the original). Amounts are debits for `valued` taken as `basis`'s
 * own direction.
 */
export async function counterLines(
  ctx: ServiceContext,
  basis: MovementRow,
  row: MovementRow,
  valued: readonly Pick<Valued, 'line' | 'value' | 'dimensions'>[],
): Promise<GlLine[]> {
  // Debit the counter for an outflow, credit it for an inflow (as seen by `basis`).
  const dr = basis.direction === 'out' ? 1n : -1n;
  const simple = (account: AccountRef): GlLine[] =>
    valued.map((v) => ({ account, amount: dr * v.value, dimensions: v.dimensions }));
  switch (basis.kind) {
    case 'receipt':
    case 'supplierReturn':
      return simple(basis.offsetAccount as AccountRef);
    case 'opening':
      return simple({ mapping: 'openingBalanceEquity' });
    case 'adjustment':
    case 'wastage': {
      const r = await findReasonAny(ctx, basis.reasonCode ?? '');
      const fallback = basis.kind === 'wastage' ? MAPPING_KEYS.wastage : MAPPING_KEYS.adjustment;
      return simple(r ?? { mapping: fallback });
    }
    case 'issue':
    case 'return': {
      const issue =
        basis.kind === 'return'
          ? (await loadMovement(ctx, basis.returnedMovementId ?? '')).row
          : basis;
      const purpose = resolvePurpose(ctx, issue.purpose ?? 'consumption');
      for (const key of purpose.requiredDimensions ?? []) {
        for (const v of valued) {
          if (!v.dimensions[key]) {
            throw new InventoryInvalid({ reason: `dimension_required:${key}` });
          }
        }
      }
      if (purpose.counterLines) {
        const built: readonly CounterLine[] = await purpose.counterLines(ctx, {
          movementId: row.id,
          locationId: row.locationId,
          postingDate: row.postingDate,
          dimensions: row.dimensions,
          lines: valued.map((v) => ({
            itemId: v.line.itemId,
            quantityInStockUnit: v.line.quantityInStockUnit,
            value: v.value,
            dimensions: v.dimensions,
          })),
        });
        const total = valued.reduce((s, v) => s + v.value, 0n);
        const sum = built.reduce((s, l) => s + l.amount, 0n);
        if (sum !== total) throw new InventoryInvalid({ reason: `purpose_lines:${purpose.id}` });
        return built.map((l) => ({
          account: l.account,
          amount: dr * l.amount,
          dimensions: { ...l.dimensions },
        }));
      }
      return simple(purpose.account ?? { mapping: MAPPING_KEYS.consumption });
    }
    default:
      throw new InventoryInvalid({ reason: `kind_not_available:${basis.kind}` });
  }
}

async function findReasonAny(ctx: ServiceContext, code: string): Promise<AccountRef | null> {
  const r = await findReason(ctx, code).catch((err: unknown) => {
    // A reason made inactive after the original posted still applies to its reversal.
    if (InventoryInvalid.is(err) && err.params.reason.startsWith('inactive_reason')) return null;
    throw err;
  });
  return r?.account ?? null;
}

/** Groups lines by account and dimensions and drops the ones that net to zero. */
export function groupLines(lines: readonly GlLine[]): GlLine[] {
  const groups = new Map<string, GlLine>();
  for (const l of lines) {
    if (l.amount === 0n) continue;
    const dims = Object.fromEntries(
      Object.entries(l.dimensions).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const key = `${refKey(l.account)}|${JSON.stringify(dims)}`;
    const g = groups.get(key);
    if (g) g.amount += l.amount;
    else groups.set(key, { account: l.account, amount: l.amount, dimensions: dims });
  }
  return [...groups.values()].filter((g) => g.amount !== 0n);
}

export async function postJournal(
  ctx: ServiceContext,
  input: {
    reference: string;
    date: string;
    description: string | null;
    source: { type: string; id: string };
    lines: readonly GlLine[];
  },
): Promise<string | null> {
  const lines = groupLines(input.lines);
  if (lines.length < 2) return null;
  const result = await ctx.plugin(accountingRef).postJournal({
    postingDate: input.date,
    ...(input.description ? { description: input.description } : {}),
    source: input.source,
    reference: input.reference,
    lines: lines.map((l) => ({
      account: l.account,
      amount: l.amount,
      ...(Object.keys(l.dimensions).length ? { dimensions: l.dimensions } : {}),
    })),
  });
  return result.postedEntryId;
}

/** The default GL lines: stock against the basis's counter, flipped for a reversal. */
export async function defaultGlLines(
  ctx: ServiceContext,
  row: MovementRow,
  basis: MovementRow,
  valued: readonly Valued[],
): Promise<GlLine[]> {
  const sign = row.direction === 'in' ? 1n : -1n;
  const stock: GlLine[] = valued.map((v) => ({
    account: v.stockAccount,
    amount: sign * v.value,
    dimensions: v.dimensions,
  }));
  const reversal = basis.id !== row.id;
  const counter = (await counterLines(ctx, basis, row, valued)).map((l) =>
    reversal ? { ...l, amount: -l.amount } : l,
  );
  return [...stock, ...counter];
}

export function residueLines(valued: readonly Valued[]): GlLine[] {
  return valued.flatMap((v) =>
    v.residue === 0n
      ? []
      : [
          { account: v.stockAccount, amount: -v.residue, dimensions: v.dimensions },
          { account: { mapping: 'rounding' }, amount: v.residue, dimensions: v.dimensions },
        ],
  );
}

export interface Posted {
  readonly output: MovementOutput;
  readonly valued: readonly Valued[];
  readonly postedEntryId: string | null;
}

/** Values and posts a movement row (draft or submitted), then marks it posted. */
export async function postRow(
  ctx: ServiceContext,
  row: MovementRow,
  lines: readonly LineRow[],
  opts: PostOptions = {},
): Promise<Posted> {
  const currency = await functionalCurrency(ctx);
  const { valued, backdated } = await valueLines(ctx, row, lines, currency, opts);
  const counter = opts.counterAddress ?? flowAddress(FLOW[row.kind]);
  for (const v of valued) {
    if (v.line.reservationId) {
      await fulfilReservation(ctx, v.line.reservationId, row, v.line.itemId, v.units);
    }
    await postStockBook(ctx, row, v, currency.asset, counter);
  }
  let postedEntryId: string | null = null;
  if (!opts.skipGl) {
    const main = opts.gl
      ? await opts.gl(valued)
      : await defaultGlLines(ctx, row, opts.basis ?? row, valued);
    postedEntryId = await postJournal(ctx, {
      reference: `inventory:movement:${row.id}`,
      date: row.postingDate,
      description: row.description,
      source: { type: 'inventory.movement', id: row.id },
      lines: [...main, ...residueLines(valued)],
    });
  }
  const sign = row.direction === 'in' ? 1n : -1n;
  for (const v of valued) {
    await ctx.tx
      .update(movementLine)
      .set({ value: sign * v.value })
      .where(and(eq(movementLine.movementId, row.id), eq(movementLine.lineNo, v.line.lineNo)));
  }
  const [posted] = await ctx.tx
    .update(movement)
    .set({
      status: 'posted',
      holdReason: null,
      postedEntryId,
      isBackdated: backdated.length > 0,
      postedAt: new Date(),
      version: row.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(movement.id, row.id))
    .returning();
  if (!posted) throw new InventoryMovementNotFound({ movementId: row.id });
  await ctx.audit({
    action: 'inventory.movement.posted',
    entity: { type: 'inventory.movement', id: row.id },
    data: { number: posted.number, postedEntryId, backdated: backdated.length > 0 },
  });
  await ctx.emit(movementPosted, {
    movementId: row.id,
    kind: row.kind,
    direction: row.direction,
    locationId: row.locationId,
    postingDate: row.postingDate,
    lines: valued.map((v) => ({
      itemId: v.line.itemId,
      quantityInStockUnit: fromUnits(v.units),
      value: (sign * v.value).toString(),
    })),
  });
  for (const itemId of backdated) await correctBackdated(ctx, posted, itemId);
  const output = await loadMovement(ctx, row.id).then((m) => present(m.row, m.lines));
  return { output, valued, postedEntryId };
}

/** Inserts a movement row and its lines as a draft (documents that post at once use this). */
export async function insertMovement(
  ctx: ServiceContext,
  values: Omit<typeof movement.$inferInsert, 'organizationId' | 'createdBy'>,
  lines: readonly Omit<typeof movementLine.$inferInsert, 'movementId' | 'organizationId'>[],
): Promise<{ row: MovementRow; lines: LineRow[] }> {
  const [row] = await ctx.tx
    .insert(movement)
    .values({ ...values, organizationId: ctx.organizationId, createdBy: ctx.actor })
    .returning();
  if (!row) throw new InventoryInvalid({ reason: 'movement_not_saved' });
  if (lines.length) {
    await ctx.tx
      .insert(movementLine)
      .values(lines.map((l) => ({ ...l, movementId: row.id, organizationId: ctx.organizationId })));
  }
  const loaded = await loadMovement(ctx, row.id);
  return loaded;
}
