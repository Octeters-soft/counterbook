// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { accountingRef } from '@counterbook/accounting';
import { ledgerRef } from '@counterbook/ledger';
import { posting } from '@counterbook/ledger/schema';
import { and, eq, max, sql } from 'drizzle-orm';
import { InventoryPrecision } from './model.js';

/** Quantities in the stock book are integers in millionths of the stock unit. */
export const QTY_SCALE = 6;
const QTY_FACTOR = new Decimal(10).pow(QTY_SCALE);

export const STOCK_BOOK = 'stock';

export function qtyAsset(itemId: string): string {
  return `ITEM:${itemId}/${String(QTY_SCALE)}`;
}

export function locAddress(locationId: string, itemId: string): string {
  return `stock:loc:${locationId}:item:${itemId}`;
}

export function layerAddress(locationId: string, itemId: string, layerId: string): string {
  return `stock:layer:${locationId}:${itemId}:${layerId}`;
}

/** Memo contra of the layers: always minus their sum. */
export function layersAddress(locationId: string, itemId: string): string {
  return `stock:layers:${locationId}:${itemId}`;
}

export function transitAddress(transferId: string): string {
  return `stock:transit:${transferId}`;
}

export function reservedAddress(reservationId: string): string {
  return `stock:reserved:${reservationId}`;
}

/** The outside world for a movement kind. Address segments are lowercase words. */
export function flowAddress(kind: string): string {
  return `stock:flow:${kind.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

/** A decimal quantity in the stock unit → scaled integer units; more than six decimals fails. */
export function toUnits(quantity: string | Decimal, itemId: string): bigint {
  const scaled = new Decimal(quantity).times(QTY_FACTOR);
  if (!scaled.isInteger()) {
    throw new InventoryPrecision({ itemId, quantity: new Decimal(quantity).toString() });
  }
  return BigInt(scaled.toFixed(0));
}

export function fromUnits(units: bigint): string {
  return new Decimal(units.toString()).div(QTY_FACTOR).toFixed(QTY_SCALE);
}

/** a × b / c rounded half to even, for non-negative c. */
export function mulDivHalfEven(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new Error('division by zero');
  const n = a * b;
  const negative = n < 0n !== c < 0n;
  const an = n < 0n ? -n : n;
  const ac = c < 0n ? -c : c;
  let q = an / ac;
  const r2 = (an % ac) * 2n;
  if (r2 > ac || (r2 === ac && q % 2n === 1n)) q += 1n;
  return negative ? -q : q;
}

/** round_half_even(quantity × unitCost) in minor units of `precision`. */
export function valueOf(quantity: string, unitCost: string, precision: number): bigint {
  const v = new Decimal(quantity).times(unitCost).times(new Decimal(10).pow(precision));
  return BigInt(v.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toFixed(0));
}

export interface Currency {
  readonly code: string;
  readonly precision: number;
  readonly asset: string;
}

export async function functionalCurrency(ctx: ServiceContext): Promise<Currency> {
  const s = await ctx.plugin(accountingRef).getSettings({});
  return {
    code: s.functionalCurrency,
    precision: s.currencyPrecision,
    asset: `${s.functionalCurrency}/${String(s.currencyPrecision)}`,
  };
}

/** Serializes movements of one item at one location. Call in sorted order. */
export async function lockStock(ctx: ServiceContext, locationId: string, itemId: string) {
  await ctx.tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
      'inventory',
      ctx.organizationId,
      locationId,
      itemId,
    ])}, 0))`,
  );
}

export interface OnHand {
  readonly units: bigint;
  readonly available: bigint;
  readonly value: bigint;
}

export async function onHandAt(
  ctx: ServiceContext,
  locationId: string,
  itemId: string,
  valueAsset: string,
  asOf?: string,
): Promise<OnHand> {
  const ledger = ctx.plugin(ledgerRef);
  const account = locAddress(locationId, itemId);
  const base = { book: STOCK_BOOK, account, ...(asOf ? { asOf } : {}) };
  const qty = await ledger.getBalance({ ...base, asset: qtyAsset(itemId) });
  const value = await ledger.getBalance({ ...base, asset: valueAsset });
  return { units: qty.posted, available: qty.available, value: value.posted };
}

/** The latest effective date posted for an item at a location, or null. */
export async function latestMovementDate(
  ctx: ServiceContext,
  locationId: string,
  itemId: string,
): Promise<string | null> {
  const [row] = await ctx.tx
    .select({ latest: max(posting.effectiveDate) })
    .from(posting)
    .where(
      and(
        eq(posting.organizationId, ctx.organizationId),
        eq(posting.book, STOCK_BOOK),
        eq(posting.account, locAddress(locationId, itemId)),
      ),
    );
  return row?.latest ?? null;
}

export function mergeDimensions(
  ...sets: (Readonly<Record<string, string>> | null | undefined)[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const set of sets) if (set) Object.assign(out, set);
  return out;
}
