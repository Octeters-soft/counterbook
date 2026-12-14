// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { and, desc, eq, exists, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { Dimensions, Id, ProcurementInvalid } from './model.js';

/** The paging and dimension inputs that every procurement list takes. */
export const PageInput = {
  dimensions: Dimensions.optional(),
  limit: z.number().int().min(1).max(200).default(50),
  before: Id.optional(),
};

export function pageOutput<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next: z.string().nullable() });
}

interface Header {
  readonly id: PgColumn;
  readonly createdAt: PgColumn;
  readonly organizationId: PgColumn;
}

/**
 * Rows older than the row `before` names: `(created_at, id)` below its pair, so a caller-given
 * id that does not sort by time still pages in creation order. The cursor row is read in SQL to
 * keep the microseconds of `created_at`, which a JavaScript date drops.
 */
export function olderThan(
  ctx: ServiceContext,
  table: PgTable & Header,
  before: string | undefined,
): SQL | undefined {
  if (!before) return undefined;
  return sql`(${table.createdAt}, ${table.id}) < (
    select cursor_row.created_at, cursor_row.id from ${table} as cursor_row
    where cursor_row.id = ${before} and cursor_row.organization_id = ${ctx.organizationId}
  )`;
}

export function newestFirst(table: Header): SQL[] {
  return [desc(table.createdAt), desc(table.id)];
}

/** Cuts the extra row that tells whether another page follows. */
export function takePage<R extends { id: string }>(
  rows: readonly R[],
  limit: number,
): { rows: R[]; next: string | null } {
  const page = rows.slice(0, limit);
  return { rows: page, next: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
}

/** A line's dimensions hold every entry of the filter (`@>`); undefined when there is none. */
export function dimensionsHold(
  column: PgColumn,
  filter: Readonly<Record<string, string>> | undefined,
): SQL | undefined {
  if (!filter || Object.keys(filter).length === 0) return undefined;
  return sql`${column} @> ${JSON.stringify(filter)}::jsonb`;
}

/**
 * The documents with at least one line whose dimensions hold the filter: an `exists` over the
 * line table, joined to its header by `link`. Undefined when the filter is empty.
 */
export function anyLine(
  ctx: ServiceContext,
  lineTable: PgTable,
  link: SQL,
  dimensions: PgColumn,
  filter: Readonly<Record<string, string>> | undefined,
): SQL | undefined {
  const match = dimensionsHold(dimensions, filter);
  if (!match) return undefined;
  return exists(
    ctx.tx
      .select({ one: sql`1` })
      .from(lineTable)
      .where(and(link, match)),
  );
}

/** Groups rows by the id of their parent, for one query over a whole page. */
export function groupBy<R>(rows: readonly R[], key: (row: R) => string): Map<string, R[]> {
  const groups = new Map<string, R[]>();
  for (const row of rows) {
    const id = key(row);
    const list = groups.get(id);
    if (list) list.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

/** Refuses a cursor that names no document of the organization. */
export async function requireCursor(
  ctx: ServiceContext,
  table: PgTable & Header,
  before: string | undefined,
): Promise<void> {
  if (!before) return;
  const [row] = await ctx.tx
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.id, before), eq(table.organizationId, ctx.organizationId)));
  if (!row) throw new ProcurementInvalid({ reason: 'cursor' });
}
