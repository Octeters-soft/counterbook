// SPDX-License-Identifier: MIT
/** Data APIs. */
import { accountingRef } from '@counterbook/accounting';
import type { AccountRef } from '@counterbook/accounting';
import { account } from '@counterbook/accounting/schema';
import { defineService } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { ledgerRef } from '@counterbook/ledger';
import { posting } from '@counterbook/ledger/schema';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { StockAccountResolver } from './accounts.js';
import { loadLayers, todayOf, trackedItem } from './engine.js';
import { findLocation } from './locations.js';
import { location, movement, movementLine } from './schema.js';
import {
  fromUnits,
  functionalCurrency,
  mulDivHalfEven,
  QTY_SCALE,
  qtyAsset,
  STOCK_BOOK,
  toUnits,
} from './stock.js';

const Id = z.uuid();
const IsoDate = z.iso.date();
const ADDRESS = /^stock:loc:([0-9a-f-]{36}):item:([0-9a-f-]{36})$/;

export const OnHandRow = z.object({
  locationId: z.string(),
  itemId: z.string(),
  quantity: z.string(),
  reserved: z.string(),
  available: z.string(),
  value: z.bigint(),
  /** Value per stock unit in minor units (six places, half to even); null with no quantity. */
  unitCost: z.string().nullable(),
});
export type OnHandRow = z.output<typeof OnHandRow>;

interface RawRow {
  locationId: string;
  itemId: string;
  units: bigint;
  available: bigint;
  value: bigint;
}

/** Locations under `locationId` (itself included), or null for all. */
async function subtree(ctx: ServiceContext, locationId?: string): Promise<Set<string> | null> {
  if (!locationId) return null;
  await findLocation(ctx, locationId);
  const rows = await ctx.tx
    .select({ id: location.id, parentId: location.parentId })
    .from(location)
    .where(eq(location.organizationId, ctx.organizationId));
  const children = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    children.set(r.parentId, [...(children.get(r.parentId) ?? []), r.id]);
  }
  const out = new Set<string>();
  const stack = [locationId];
  while (stack.length) {
    const id = stack.pop() ?? '';
    if (out.has(id)) continue;
    out.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return out;
}

async function stockRows(
  ctx: ServiceContext,
  input: {
    locationId?: string | undefined;
    itemId?: string | undefined;
    asOf?: string | undefined;
  },
): Promise<RawRow[]> {
  const currency = await functionalCurrency(ctx);
  const within = await subtree(ctx, input.locationId);
  const balances = await ctx.plugin(ledgerRef).balances({
    book: STOCK_BOOK,
    accountPrefix: 'stock:loc:',
    nonZero: true,
    ...(input.asOf ? { asOf: input.asOf } : {}),
  });
  const rows = new Map<string, RawRow>();
  for (const b of balances) {
    const m = ADDRESS.exec(b.account);
    if (!m) continue;
    const [, locationId = '', itemId = ''] = m;
    if (within && !within.has(locationId)) continue;
    if (input.itemId && input.itemId !== itemId) continue;
    const key = `${locationId}:${itemId}`;
    const row = rows.get(key) ?? { locationId, itemId, units: 0n, available: 0n, value: 0n };
    if (b.asset === qtyAsset(itemId)) {
      row.units += b.posted;
      row.available += b.available;
    } else if (b.asset === currency.asset) row.value += b.posted;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) =>
    a.locationId === b.locationId
      ? a.itemId.localeCompare(b.itemId)
      : a.locationId.localeCompare(b.locationId),
  );
}

function unitCost(value: bigint, units: bigint): string | null {
  if (units === 0n) return null;
  return new Decimal(value.toString())
    .times(new Decimal(10).pow(QTY_SCALE))
    .div(units.toString())
    .toDecimalPlaces(6, Decimal.ROUND_HALF_EVEN)
    .toString();
}

/** The GL account id an account reference resolves to (a mapping's default, without dimensions). */
async function accountIdOf(ctx: ServiceContext, ref: AccountRef): Promise<string | null> {
  if ('id' in ref) return ref.id;
  const accounting = ctx.plugin(accountingRef);
  if ('code' in ref) return (await accounting.getAccount({ code: ref.code })).id;
  const { mappings } = await accounting.listDefaultAccounts({});
  return (
    mappings.find((m) => m.key === ref.mapping && Object.keys(m.dimensions).length === 0)
      ?.accountId ?? null
  );
}

async function glBalance(ctx: ServiceContext, accountId: string, asset: string, asOf?: string) {
  const rows = await ctx.plugin(ledgerRef).balances({
    book: 'gl',
    accountPrefix: `acct:${accountId}`,
    asset,
    ...(asOf ? { asOf } : {}),
  });
  return rows.reduce((s, r) => s + r.posted, 0n);
}

const MovementReportRow = z.object({
  movementId: z.string(),
  number: z.string().nullable(),
  kind: z.string(),
  postingDate: z.string(),
  lineNo: z.number().int(),
  quantity: z.string(),
  value: z.bigint(),
  runningQuantity: z.string(),
  runningValue: z.bigint(),
});

const signed = (units: bigint) => (units < 0n ? '-' : '') + fromUnits(units < 0n ? -units : units);

export const reportServices = {
  /** Quantity, reserved and available by item and location (subtree), as of a date. */
  onHand: defineService({
    input: z.object({ locationId: Id.optional(), itemId: Id.optional(), asOf: IsoDate.optional() }),
    output: z.array(OnHandRow),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      return (await stockRows(ctx, input)).map((r) => ({
        locationId: r.locationId,
        itemId: r.itemId,
        quantity: fromUnits(r.units),
        reserved: fromUnits(r.units - r.available),
        available: fromUnits(r.available),
        value: r.value,
        unitCost: unitCost(r.value, r.units),
      }));
    },
  }),

  /** An item's movement lines at a location, with running quantity and value. */
  movementHistory: defineService({
    input: z.object({
      locationId: Id,
      itemId: Id,
      from: IsoDate.optional(),
      to: IsoDate.optional(),
    }),
    output: z.array(MovementReportRow),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select({
          movementId: movement.id,
          number: movement.number,
          kind: movement.kind,
          direction: movement.direction,
          postingDate: movement.postingDate,
          lineNo: movementLine.lineNo,
          qty: movementLine.quantityInStockUnit,
          value: movementLine.value,
        })
        .from(movementLine)
        .innerJoin(movement, eq(movement.id, movementLine.movementId))
        .where(
          and(
            eq(movement.organizationId, ctx.organizationId),
            eq(movement.locationId, input.locationId),
            eq(movementLine.itemId, input.itemId),
            inArray(movement.status, ['posted', 'reversed']),
            ...(input.to ? [lte(movement.postingDate, input.to)] : []),
          ),
        )
        .orderBy(
          asc(movement.postingDate),
          asc(movement.postedAt),
          asc(movement.id),
          asc(movementLine.lineNo),
        );
      let units = 0n;
      let value = 0n;
      const out = [];
      for (const r of rows) {
        const q = toUnits(r.qty, input.itemId) * (r.direction === 'in' ? 1n : -1n);
        units += q;
        value += r.value ?? 0n;
        if (input.from && r.postingDate < input.from) continue;
        out.push({
          movementId: r.movementId,
          number: r.number,
          kind: r.kind,
          postingDate: r.postingDate,
          lineNo: r.lineNo,
          quantity: signed(q),
          value: r.value ?? 0n,
          runningQuantity: fromUnits(units),
          runningValue: value,
        });
      }
      return out;
    },
  }),

  /**
   * Quantity, value and unit cost by item and location; totals per stock account against its GL
   * balance. A difference means a manual journal touched a stock account, or a bug.
   */
  valuation: defineService({
    input: z.object({ locationId: Id.optional(), asOf: IsoDate.optional() }),
    output: z.object({
      currency: z.string(),
      lines: z.array(OnHandRow.omit({ reserved: true, available: true })),
      accounts: z.array(
        z.object({
          accountId: z.string().nullable(),
          stockBook: z.bigint(),
          gl: z.bigint().nullable(),
          difference: z.bigint().nullable(),
        }),
      ),
      total: z.bigint(),
    }),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const currency = await functionalCurrency(ctx);
      const rows = await stockRows(ctx, input);
      const resolver = new StockAccountResolver(ctx);
      const byAccount = new Map<string | null, bigint>();
      for (const r of rows) {
        const info = await trackedItem(ctx, r.itemId);
        const ref = await resolver.resolve(r.itemId, info.categoryId, r.locationId);
        const id = await accountIdOf(ctx, ref);
        byAccount.set(id, (byAccount.get(id) ?? 0n) + r.value);
      }
      const accounts = [];
      for (const [accountId, stockBook] of byAccount) {
        // A GL balance covers every location, so it is compared only for the whole organization.
        const gl =
          accountId && !input.locationId
            ? await glBalance(ctx, accountId, currency.asset, input.asOf)
            : null;
        accounts.push({
          accountId,
          stockBook,
          gl,
          difference: gl === null ? null : stockBook - gl,
        });
      }
      return {
        currency: currency.code,
        lines: rows.map((r) => ({
          locationId: r.locationId,
          itemId: r.itemId,
          quantity: fromUnits(r.units),
          value: r.value,
          unitCost: unitCost(r.value, r.units),
        })),
        accounts,
        total: rows.reduce((s, r) => s + r.value, 0n),
      };
    },
  }),

  /**
   * On-hand by age. FIFO ages its layers; moving average assumes the oldest receipts were used
   * first, so what is left is the newest inflows, valued at the current average.
   */
  ageing: defineService({
    input: z.object({
      locationId: Id.optional(),
      itemId: Id.optional(),
      asOf: IsoDate.optional(),
      buckets: z.array(z.number().int().min(1)).min(1).max(10).default([30, 60, 90]),
    }),
    output: z.array(
      z.object({
        locationId: z.string(),
        itemId: z.string(),
        buckets: z.array(z.object({ label: z.string(), quantity: z.string(), value: z.bigint() })),
      }),
    ),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const currency = await functionalCurrency(ctx);
      const asOf = input.asOf ?? (await todayOf(ctx));
      const limits = [...input.buckets].sort((a, b) => a - b);
      const labels = [
        ...limits.map((l, i) => `${String(i === 0 ? 0 : (limits[i - 1] ?? 0) + 1)}-${String(l)}`),
        `${String((limits.at(-1) ?? 0) + 1)}+`,
      ];
      const bucketOf = (date: string) => {
        const days = Math.floor((Date.parse(asOf) - Date.parse(date)) / 86_400_000);
        const i = limits.findIndex((l) => days <= l);
        return i === -1 ? limits.length : i;
      };
      const out = [];
      for (const r of await stockRows(ctx, { ...input, asOf })) {
        if (r.units <= 0n) continue;
        const qty = [...limits.map(() => 0n), 0n];
        const val = [...limits.map(() => 0n), 0n];
        const info = await trackedItem(ctx, r.itemId);
        if (info.method === 'fifo' && !input.asOf) {
          for (const layer of await loadLayers(ctx, r.locationId, r.itemId, currency.asset)) {
            const b = bucketOf(layer.date);
            qty[b] = (qty[b] ?? 0n) + layer.units;
            val[b] = (val[b] ?? 0n) + layer.value;
          }
        } else {
          const inflows = await ctx.tx
            .select({ date: movement.postingDate, qty: movementLine.quantityInStockUnit })
            .from(movementLine)
            .innerJoin(movement, eq(movement.id, movementLine.movementId))
            .where(
              and(
                eq(movement.organizationId, ctx.organizationId),
                eq(movement.locationId, r.locationId),
                eq(movementLine.itemId, r.itemId),
                eq(movement.direction, 'in'),
                inArray(movement.status, ['posted', 'reversed']),
                lte(movement.postingDate, asOf),
              ),
            )
            .orderBy(desc(movement.postingDate), desc(movement.postedAt));
          let left = r.units;
          for (const f of inflows) {
            if (left === 0n) break;
            const units = toUnits(f.qty, r.itemId);
            if (units === 0n) continue;
            const take = units < left ? units : left;
            const b = bucketOf(f.date);
            qty[b] = (qty[b] ?? 0n) + take;
            left -= take;
          }
          // Quantity no inflow in history explains counts as the oldest.
          qty[limits.length] = (qty[limits.length] ?? 0n) + left;
          let assigned = 0n;
          const last = qty.reduce((idx, q, i) => (q > 0n ? i : idx), 0);
          qty.forEach((q, i) => {
            const v = i === last ? r.value - assigned : mulDivHalfEven(r.value, q, r.units);
            val[i] = v;
            assigned += v;
          });
        }
        out.push({
          locationId: r.locationId,
          itemId: r.itemId,
          buckets: labels.map((label, i) => ({
            label,
            quantity: fromUnits(qty[i] ?? 0n),
            value: val[i] ?? 0n,
          })),
        });
      }
      return out;
    },
  }),

  /** Issued quantity and value (net of returns) by dimension value and month. */
  consumption: defineService({
    input: z.object({
      from: IsoDate,
      to: IsoDate,
      dimension: z.string().min(1).max(64).optional(),
    }),
    output: z.array(
      z.object({
        period: z.string(),
        dimensionValue: z.string().nullable(),
        items: z.array(z.object({ itemId: z.string(), quantity: z.string() })),
        value: z.bigint(),
      }),
    ),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const currency = await functionalCurrency(ctx);
      const dim = input.dimension
        ? sql<string | null>`${posting.dimensions} ->> ${input.dimension}`
        : sql<string | null>`NULL::text`;
      const period = sql<string>`to_char(${posting.effectiveDate}, 'YYYY-MM')`;
      const sub = ctx.tx
        .select({
          period: period.as('period'),
          dimensionValue: dim.as('dimension_value'),
          asset: posting.asset,
          amount: posting.amount,
        })
        .from(posting)
        .where(
          and(
            eq(posting.organizationId, ctx.organizationId),
            eq(posting.book, STOCK_BOOK),
            eq(posting.account, 'stock:flow:issue'),
            gte(posting.effectiveDate, input.from),
            lte(posting.effectiveDate, input.to),
          ),
        )
        .as('p');
      const rows = await ctx.tx
        .select({
          period: sub.period,
          dimensionValue: sub.dimensionValue,
          asset: sub.asset,
          amount: sql<string>`sum(${sub.amount})`,
        })
        .from(sub)
        .groupBy(sub.period, sub.dimensionValue, sub.asset)
        .orderBy(sub.period, sub.dimensionValue);
      const groups = new Map<
        string,
        {
          period: string;
          dimensionValue: string | null;
          items: { itemId: string; quantity: string }[];
          value: bigint;
        }
      >();
      for (const r of rows) {
        const key = `${r.period}|${r.dimensionValue ?? ''}`;
        const g = groups.get(key) ?? {
          period: r.period,
          dimensionValue: r.dimensionValue,
          items: [],
          value: 0n,
        };
        const amount = BigInt(r.amount);
        if (r.asset === currency.asset) g.value += amount;
        else if (r.asset.startsWith('ITEM:')) {
          g.items.push({
            itemId: r.asset.slice(5, r.asset.indexOf('/')),
            quantity: signed(amount),
          });
        }
        groups.set(key, g);
      }
      return [...groups.values()];
    },
  }),

  /**
   * The control-account invariant for the whole organization: the stock book's
   * value (locations and transit) equals the GL balance of the accounts with subtype `stock`.
   */
  stockReconciliation: defineService({
    input: z.object({ asOf: IsoDate.optional() }),
    output: z.object({ stockBook: z.bigint(), gl: z.bigint(), difference: z.bigint() }),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const currency = await functionalCurrency(ctx);
      const ledger = ctx.plugin(ledgerRef);
      const asOf = input.asOf ? { asOf: input.asOf } : {};
      let stockBook = 0n;
      for (const prefix of ['stock:loc:', 'stock:transit:']) {
        const rows = await ledger.balances({
          book: STOCK_BOOK,
          accountPrefix: prefix,
          asset: currency.asset,
          ...asOf,
        });
        stockBook += rows.reduce((s, r) => s + r.posted, 0n);
      }
      const accounts = await ctx.tx
        .select({ id: account.id })
        .from(account)
        .where(
          and(
            eq(account.organizationId, ctx.organizationId),
            eq(account.subtype, 'stock'),
            eq(account.isGroup, false),
          ),
        );
      let gl = 0n;
      for (const a of accounts) gl += await glBalance(ctx, a.id, currency.asset, input.asOf);
      return { stockBook, gl, difference: stockBook - gl };
    },
  }),
};
