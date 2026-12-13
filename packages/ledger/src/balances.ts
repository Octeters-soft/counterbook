// SPDX-License-Identifier: MIT
import type { DbTransaction } from '@counterbook/core';
import { and, asc, eq, inArray, like, lte, ne, or, sql, sum } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { BalanceOutput } from './model.js';
import {
  dailyBalance,
  dailyBalanceByDimension,
  holdLine,
  posting,
  dailyBalanceProgress,
} from './schema.js';

export interface BalanceQuery {
  readonly organizationId: string;
  readonly book: string;
  readonly pairs?: readonly { account: string; asset: string }[];
  readonly accounts?: readonly string[];
  readonly accountPrefix?: string;
  readonly asset?: string;
  readonly asOf?: string;
  readonly groupDepth?: number;
  readonly nonZero?: boolean;
}

interface Row {
  account: string;
  asset: string;
  posted: string | null;
  pendingIn: string | null;
  pendingOut: string | null;
}

interface Scoped {
  readonly organizationId: AnyPgColumn;
  readonly book: AnyPgColumn;
  readonly account: AnyPgColumn;
  readonly asset: AnyPgColumn;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function grouped(column: AnyPgColumn, q: BalanceQuery) {
  return q.groupDepth
    ? sql<string>`array_to_string((string_to_array(${column}, ':'))[1:${q.groupDepth}::int], ':')`.as(
        'account',
      )
    : sql<string>`${column}`.as('account');
}

function nonZero(q: BalanceQuery, ...parts: SQLWrapper[]): SQL | undefined {
  return q.nonZero ? or(...parts.map((part) => ne(sum(part), '0'))) : undefined;
}

function filters(t: Scoped, q: BalanceQuery): SQL[] {
  const parts: (SQL | undefined)[] = [eq(t.organizationId, q.organizationId), eq(t.book, q.book)];
  if (q.pairs) {
    parts.push(or(...q.pairs.map((p) => and(eq(t.account, p.account), eq(t.asset, p.asset)))));
  }
  if (q.accounts) parts.push(inArray(t.account, [...q.accounts]));
  if (q.accountPrefix) parts.push(like(t.account, `${escapeLike(q.accountPrefix)}%`));
  if (q.asset) parts.push(eq(t.asset, q.asset));
  return parts.filter((p) => p !== undefined);
}

function cursor(tx: DbTransaction, organizationId: string) {
  return tx.$with('c').as(
    tx
      .select({
        postingDbTransactionId:
          sql<string>`coalesce(max(${dailyBalanceProgress.postingDbTransactionId}), '0'::xid8)`.as(
            'posting_db_transaction_id',
          ),
        postingSequenceNo:
          sql<string>`coalesce(max(${dailyBalanceProgress.postingSequenceNo}), 0)`.as(
            'posting_sequence_no',
          ),
        pendingDbTransactionId:
          sql<string>`coalesce(max(${dailyBalanceProgress.pendingDbTransactionId}), '0'::xid8)`.as(
            'pending_db_transaction_id',
          ),
        pendingSequenceNo:
          sql<string>`coalesce(max(${dailyBalanceProgress.pendingSequenceNo}), 0)`.as(
            'pending_sequence_no',
          ),
      })
      .from(dailyBalanceProgress)
      .where(eq(dailyBalanceProgress.organizationId, organizationId)),
  );
}

function toOutput(book: string, r: Row): BalanceOutput {
  const posted = BigInt(r.posted ?? 0);
  const pendingIn = BigInt(r.pendingIn ?? 0);
  const pendingOut = BigInt(r.pendingOut ?? 0);
  return {
    book,
    account: r.account,
    asset: r.asset,
    posted,
    pendingIn,
    pendingOut,
    available: posted + pendingOut,
  };
}

export async function readBalances(tx: DbTransaction, q: BalanceQuery): Promise<BalanceOutput[]> {
  if (q.pairs?.length === 0 || q.accounts?.length === 0) return [];
  const c = cursor(tx, q.organizationId);
  const r = dailyBalance;
  const p = posting;
  const e = holdLine;
  // Every arm of the union names its computed fields the same way: drizzle-orm 1.0 reads the
  // subquery's fields from them, and refuses a raw SQL field without an alias.
  const x = tx
    .select({
      account: grouped(r.account, q),
      asset: r.asset,
      posted: sql<string>`${r.postedAmount}`.as('posted'),
      pendingIn: sql<string>`${r.pendingInAmount}`.as('pending_in'),
      pendingOut: sql<string>`${r.pendingOutAmount}`.as('pending_out'),
    })
    .from(r)
    .where(and(...filters(r, q), q.asOf ? lte(r.day, q.asOf) : undefined))
    .unionAll(
      tx
        .select({
          account: grouped(p.account, q),
          asset: p.asset,
          posted: sql<string>`${p.amount}::numeric`.as('posted'),
          pendingIn: sql<string>`0`.as('pending_in'),
          pendingOut: sql<string>`0`.as('pending_out'),
        })
        .from(p)
        .crossJoin(c)
        .where(
          and(
            ...filters(p, q),
            q.asOf ? lte(p.effectiveDate, q.asOf) : undefined,
            sql`(${p.dbTransactionId}, ${p.sequenceNo}) > (${c.postingDbTransactionId}, ${c.postingSequenceNo})`,
          ),
        ),
    )
    .unionAll(
      tx
        .select({
          account: grouped(e.account, q),
          asset: e.asset,
          posted: sql<string>`0`.as('posted'),
          pendingIn: sql<string>`CASE WHEN ${e.direction} = 'in' THEN ${e.amount} ELSE 0 END`.as(
            'pending_in',
          ),
          pendingOut: sql<string>`CASE WHEN ${e.direction} = 'out' THEN ${e.amount} ELSE 0 END`.as(
            'pending_out',
          ),
        })
        .from(e)
        .crossJoin(c)
        .where(
          and(
            ...filters(e, q),
            q.asOf ? lte(e.effectiveDate, q.asOf) : undefined,
            sql`(${e.dbTransactionId}, ${e.sequenceNo}) > (${c.pendingDbTransactionId}, ${c.pendingSequenceNo})`,
          ),
        ),
    )
    .as('x');
  const rows = await tx
    .with(c)
    .select({
      account: x.account,
      asset: x.asset,
      posted: sum(x.posted),
      pendingIn: sum(x.pendingIn),
      pendingOut: sum(x.pendingOut),
    })
    .from(x)
    .groupBy(x.account, x.asset)
    .having(nonZero(q, x.posted, x.pendingIn, x.pendingOut))
    .orderBy(asc(x.account), asc(x.asset));
  return rows.map((row) => toOutput(q.book, row));
}

export async function readDimensionBalances(
  tx: DbTransaction,
  q: BalanceQuery & {
    readonly dimensions: Readonly<Record<string, string>>;
    readonly useRollup: boolean;
  },
): Promise<BalanceOutput[]> {
  if (q.pairs?.length === 0 || q.accounts?.length === 0) return [];
  const p = posting;
  const postingDate = q.asOf ? lte(p.effectiveDate, q.asOf) : undefined;
  const contains = sql`${p.dimensions} @> ${JSON.stringify(q.dimensions)}::jsonb`;
  const [single] = Object.entries(q.dimensions);
  const c = cursor(tx, q.organizationId);
  const x =
    q.useRollup && single && Object.keys(q.dimensions).length === 1
      ? tx
          .select({
            account: grouped(dailyBalanceByDimension.account, q),
            asset: dailyBalanceByDimension.asset,
            posted: sql<string>`${dailyBalanceByDimension.postedAmount}`.as('posted'),
          })
          .from(dailyBalanceByDimension)
          .where(
            and(
              ...filters(dailyBalanceByDimension, q),
              eq(dailyBalanceByDimension.dimensionKey, single[0]),
              eq(dailyBalanceByDimension.dimensionValue, single[1]),
              q.asOf ? lte(dailyBalanceByDimension.day, q.asOf) : undefined,
            ),
          )
          .unionAll(
            tx
              .select({
                account: grouped(p.account, q),
                asset: p.asset,
                posted: sql<string>`${p.amount}::numeric`.as('posted'),
              })
              .from(p)
              .crossJoin(c)
              .where(
                and(
                  ...filters(p, q),
                  postingDate,
                  contains,
                  sql`(${p.dbTransactionId}, ${p.sequenceNo}) > (${c.postingDbTransactionId}, ${c.postingSequenceNo})`,
                ),
              ),
          )
          .as('x')
      : tx
          .select({
            account: grouped(p.account, q),
            asset: p.asset,
            posted: sql<string>`${p.amount}::numeric`.as('posted'),
          })
          .from(p)
          .where(and(...filters(p, q), postingDate, contains))
          .as('x');
  const rows = await tx
    .with(c)
    .select({ account: x.account, asset: x.asset, posted: sum(x.posted) })
    .from(x)
    .groupBy(x.account, x.asset)
    .having(nonZero(q, x.posted))
    .orderBy(asc(x.account), asc(x.asset));
  return rows.map((row) => toOutput(q.book, { ...row, pendingIn: null, pendingOut: null }));
}

export async function rollupLag(
  tx: DbTransaction,
  organizationId: string,
): Promise<{ postings: number; holdLines: number }> {
  const c = cursor(tx, organizationId);
  const [row] = await tx
    .with(c)
    .select({
      postings: tx.$count(
        posting,
        and(
          eq(posting.organizationId, organizationId),
          sql`(${posting.dbTransactionId}, ${posting.sequenceNo}) > (${c.postingDbTransactionId}, ${c.postingSequenceNo})`,
        ),
      ),
      holdLines: tx.$count(
        holdLine,
        and(
          eq(holdLine.organizationId, organizationId),
          sql`(${holdLine.dbTransactionId}, ${holdLine.sequenceNo}) > (${c.pendingDbTransactionId}, ${c.pendingSequenceNo})`,
        ),
      ),
    })
    .from(c);
  return { postings: row?.postings ?? 0, holdLines: row?.holdLines ?? 0 };
}
