// SPDX-License-Identifier: MIT
import { query } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, count, desc, eq, inArray, lt, or, sql, sum } from 'drizzle-orm';
import type { SQL, WithSubquery } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { readBalances } from './balances.js';
import { expireHolds } from './engine.js';
import { balanceThresholdCrossed, booksPoint } from './model.js';
import {
  dailyBalance,
  dailyBalanceByDimension,
  monitor,
  monitorState,
  holdLine,
  posting,
  dailyBalanceProgress,
} from './schema.js';

export interface RollupResult {
  readonly postings: number;
  readonly holdLines: number;
  readonly expiredHolds: number;
  readonly thresholdsCrossed: number;
  readonly busy: boolean;
}

interface Touched {
  book: string;
  account: string;
  asset: string;
}

interface BatchResult {
  n: number;
  touched: Touched[];
}

function addExcluded(column: AnyPgColumn): SQL {
  return sql`${column} + excluded.${sql.identifier(column.name)}`;
}

function horizon(dbTransactionId: AnyPgColumn): SQL {
  return lt(dbTransactionId, sql`pg_snapshot_xmin(pg_current_snapshot())`);
}

function dimensionFilter(
  ctx: ServiceContext,
  book: AnyPgColumn,
  dimension: SQL.Aliased<string>,
): SQL | undefined {
  return or(
    ...ctx
      .extensions(booksPoint)
      .flatMap((b) => (b.rollupDimensions ?? []).map((d) => and(eq(book, b.id), eq(dimension, d)))),
  );
}

function configuredDimensions(ctx: ServiceContext): [string, string][] {
  return ctx
    .extensions(booksPoint)
    .flatMap((b) => (b.rollupDimensions ?? []).map((d): [string, string] => [b.id, d]));
}

const pairKey = (pair: readonly [string, string]): string => JSON.stringify(pair);

/**
 * Brings the dimension rollup in line with the configured `rollupDimensions`. A pair added
 * since the last run is rebuilt from every posting up to the cursor (postings past the cursor
 * are rolled as usual); a pair no longer configured loses its rows, so adding it back later
 * rebuilds it from scratch. Readers use the dimension rollup only for pairs listed as complete.
 */
async function syncDimensions(ctx: ServiceContext): Promise<void> {
  const { tx, organizationId: org } = ctx;
  const [row] = await tx
    .select({ dimensions: dailyBalanceProgress.dimensions })
    .from(dailyBalanceProgress)
    .where(eq(dailyBalanceProgress.organizationId, org));
  const covered = row?.dimensions ?? [];
  const configured = configuredDimensions(ctx);
  const want = new Set(configured.map(pairKey));
  const have = new Set(covered.map(pairKey));
  const removed = covered.filter((pair) => !want.has(pairKey(pair)));
  const added = configured.filter((pair) => !have.has(pairKey(pair)));
  if (!removed.length && !added.length) return;
  const rd = dailyBalanceByDimension;
  for (const [book, dimension] of [...removed, ...added]) {
    await tx
      .delete(rd)
      .where(and(eq(rd.organizationId, org), eq(rd.book, book), eq(rd.dimensionKey, dimension)));
  }
  const p = posting;
  for (const [book, dimension] of added) {
    const src = tx
      .select({
        organizationId: p.organizationId,
        book: p.book,
        account: p.account,
        asset: p.asset,
        day: sql<string>`${p.effectiveDate}`.as('day'),
        value: sql<string>`${p.dimensions} ->> ${dimension}`.as('value'),
        amount: p.amount,
      })
      .from(p)
      .where(
        and(
          eq(p.organizationId, org),
          eq(p.book, book),
          sql`(${p.dbTransactionId}, ${p.sequenceNo}) <= (SELECT ${dailyBalanceProgress.postingDbTransactionId}, ${dailyBalanceProgress.postingSequenceNo} FROM ${dailyBalanceProgress} WHERE ${dailyBalanceProgress.organizationId} = ${org})`,
        ),
      )
      .as('src');
    await tx.insert(rd).select(
      tx
        .select({
          organizationId: src.organizationId,
          book: src.book,
          account: src.account,
          asset: src.asset,
          day: src.day,
          dimensionKey: sql<string>`${dimension}::text`.as(rd.dimensionKey.name),
          dimensionValue: src.value,
          postedAmount: sum(src.amount).as(rd.postedAmount.name),
        })
        .from(src)
        .where(sql`${src.value} IS NOT NULL`)
        .groupBy(src.organizationId, src.book, src.account, src.asset, src.day, src.value),
    );
  }
  await tx
    .update(dailyBalanceProgress)
    .set({ dimensions: configured })
    .where(eq(dailyBalanceProgress.organizationId, org));
}

/** Whether balances by `dimension` in `book` may be read from the dimension rollup. */
export async function dimensionRollupReady(
  ctx: ServiceContext,
  book: string,
  dimension: string,
): Promise<boolean> {
  const key = pairKey([book, dimension]);
  if (!configuredDimensions(ctx).some((pair) => pairKey(pair) === key)) return false;
  const [row] = await ctx.tx
    .select({ dimensions: dailyBalanceProgress.dimensions })
    .from(dailyBalanceProgress)
    .where(eq(dailyBalanceProgress.organizationId, ctx.organizationId));
  return (row?.dimensions ?? []).some((pair) => pairKey(pair) === key);
}

async function rollPostings(ctx: ServiceContext, batchSize: number): Promise<BatchResult> {
  const { tx, organizationId: org } = ctx;
  const p = posting;
  const c = tx.$with('c').as(
    tx
      .select({
        postingDbTransactionId: dailyBalanceProgress.postingDbTransactionId,
        postingSequenceNo: dailyBalanceProgress.postingSequenceNo,
      })
      .from(dailyBalanceProgress)
      .where(eq(dailyBalanceProgress.organizationId, org)),
  );
  const batch = tx.$with('batch').as(
    tx
      .select({
        organizationId: p.organizationId,
        book: p.book,
        account: p.account,
        asset: p.asset,
        amount: p.amount,
        effectiveDate: p.effectiveDate,
        dimensions: p.dimensions,
        dbTransactionId: p.dbTransactionId,
        seq: p.sequenceNo,
      })
      .from(p)
      .crossJoin(c)
      .where(
        and(
          eq(p.organizationId, org),
          sql`(${p.dbTransactionId}, ${p.sequenceNo}) > (${c.postingDbTransactionId}, ${c.postingSequenceNo})`,
          horizon(p.dbTransactionId),
        ),
      )
      .orderBy(asc(p.dbTransactionId), asc(p.sequenceNo))
      .limit(batchSize),
  );
  const r = dailyBalance;
  const agg = tx.$with('agg').as(
    tx
      .insert(r)
      .select(
        tx
          .select({
            organizationId: batch.organizationId,
            book: batch.book,
            account: batch.account,
            asset: batch.asset,
            day: batch.effectiveDate,
            postedAmount: sum(batch.amount).as(r.postedAmount.name),
            pendingInAmount: sql`0`.as(r.pendingInAmount.name),
            pendingOutAmount: sql`0`.as(r.pendingOutAmount.name),
          })
          .from(batch)
          .groupBy(
            batch.organizationId,
            batch.book,
            batch.account,
            batch.asset,
            batch.effectiveDate,
          ),
      )
      .onConflictDoUpdate({
        target: [r.organizationId, r.book, r.account, r.asset, r.day],
        set: { postedAmount: addExcluded(r.postedAmount) },
      }),
  );
  const ctes: WithSubquery[] = [c, batch, agg];
  const d = tx
    .select({
      dimension: sql<string>`key`.as('dimension'),
      value: sql<string>`value`.as('value'),
    })
    .from(sql`jsonb_each_text(${batch.dimensions})`)
    .as('d');
  const dimensions = dimensionFilter(ctx, batch.book, d.dimension);
  if (dimensions) {
    const rd = dailyBalanceByDimension;
    ctes.push(
      tx.$with('dim').as(
        tx
          .insert(rd)
          .select(
            tx
              .select({
                organizationId: batch.organizationId,
                book: batch.book,
                account: batch.account,
                asset: batch.asset,
                day: batch.effectiveDate,
                dimensionKey: d.dimension,
                dimensionValue: d.value,
                postedAmount: sum(batch.amount).as(rd.postedAmount.name),
              })
              .from(batch)
              .crossJoinLateral(d)
              .where(dimensions)
              .groupBy(
                batch.organizationId,
                batch.book,
                batch.account,
                batch.asset,
                batch.effectiveDate,
                d.dimension,
                d.value,
              ),
          )
          .onConflictDoUpdate({
            target: [
              rd.organizationId,
              rd.book,
              rd.dimensionKey,
              rd.dimensionValue,
              rd.account,
              rd.asset,
              rd.day,
            ],
            set: { postedAmount: addExcluded(rd.postedAmount) },
          }),
      ),
    );
  }
  const last = tx
    .$with('last')
    .as(
      tx
        .select({ dbTransactionId: batch.dbTransactionId, seq: batch.seq })
        .from(batch)
        .orderBy(desc(batch.dbTransactionId), desc(batch.seq))
        .limit(1),
    );
  const stats = tx.$with('stats').as(
    tx
      .select({
        n: count().as('n'),
        touched: sql<
          Touched[]
        >`jsonb_agg(DISTINCT jsonb_build_object('book', ${batch.book}, 'account', ${batch.account}, 'asset', ${batch.asset}))`.as(
          'touched',
        ),
      })
      .from(batch),
  );
  const [row] = await tx
    .with(...ctes, last, stats)
    .select({
      n: stats.n,
      touched: stats.touched,
      dbTransactionId: last.dbTransactionId,
      seq: last.seq,
    })
    .from(stats)
    .crossJoin(last);
  if (!row) return { n: 0, touched: [] };
  await tx
    .update(dailyBalanceProgress)
    .set({
      postingDbTransactionId: row.dbTransactionId,
      postingSequenceNo: row.seq,
      updatedAt: sql`now()`,
    })
    .where(eq(dailyBalanceProgress.organizationId, org));
  return { n: row.n, touched: row.touched };
}

async function rollPending(ctx: ServiceContext, batchSize: number): Promise<BatchResult> {
  const { tx, organizationId: org } = ctx;
  const e = holdLine;
  const c = tx.$with('c').as(
    tx
      .select({
        pendingDbTransactionId: dailyBalanceProgress.pendingDbTransactionId,
        pendingSequenceNo: dailyBalanceProgress.pendingSequenceNo,
      })
      .from(dailyBalanceProgress)
      .where(eq(dailyBalanceProgress.organizationId, org)),
  );
  const batch = tx.$with('batch').as(
    tx
      .select({
        organizationId: e.organizationId,
        book: e.book,
        account: e.account,
        asset: e.asset,
        direction: e.direction,
        amount: e.amount,
        effectiveDate: e.effectiveDate,
        dbTransactionId: e.dbTransactionId,
        seq: e.sequenceNo,
      })
      .from(e)
      .crossJoin(c)
      .where(
        and(
          eq(e.organizationId, org),
          sql`(${e.dbTransactionId}, ${e.sequenceNo}) > (${c.pendingDbTransactionId}, ${c.pendingSequenceNo})`,
          horizon(e.dbTransactionId),
        ),
      )
      .orderBy(asc(e.dbTransactionId), asc(e.sequenceNo))
      .limit(batchSize),
  );
  const r = dailyBalance;
  const agg = tx.$with('agg').as(
    tx
      .insert(r)
      .select(
        tx
          .select({
            organizationId: batch.organizationId,
            book: batch.book,
            account: batch.account,
            asset: batch.asset,
            day: batch.effectiveDate,
            postedAmount: sql`0`.as(r.postedAmount.name),
            pendingInAmount: sum(
              sql`CASE WHEN ${batch.direction} = 'in' THEN ${batch.amount} ELSE 0 END`,
            ).as(r.pendingInAmount.name),
            pendingOutAmount: sum(
              sql`CASE WHEN ${batch.direction} = 'out' THEN ${batch.amount} ELSE 0 END`,
            ).as(r.pendingOutAmount.name),
          })
          .from(batch)
          .groupBy(
            batch.organizationId,
            batch.book,
            batch.account,
            batch.asset,
            batch.effectiveDate,
          ),
      )
      .onConflictDoUpdate({
        target: [r.organizationId, r.book, r.account, r.asset, r.day],
        set: {
          pendingInAmount: addExcluded(r.pendingInAmount),
          pendingOutAmount: addExcluded(r.pendingOutAmount),
        },
      }),
  );
  const last = tx
    .$with('last')
    .as(
      tx
        .select({ dbTransactionId: batch.dbTransactionId, seq: batch.seq })
        .from(batch)
        .orderBy(desc(batch.dbTransactionId), desc(batch.seq))
        .limit(1),
    );
  const stats = tx.$with('stats').as(
    tx
      .select({
        n: count().as('n'),
        touched: sql<
          Touched[]
        >`jsonb_agg(DISTINCT jsonb_build_object('book', ${batch.book}, 'account', ${batch.account}, 'asset', ${batch.asset}))`.as(
          'touched',
        ),
      })
      .from(batch),
  );
  const [row] = await tx
    .with(c, batch, agg, last, stats)
    .select({
      n: stats.n,
      touched: stats.touched,
      dbTransactionId: last.dbTransactionId,
      seq: last.seq,
    })
    .from(stats)
    .crossJoin(last);
  if (!row) return { n: 0, touched: [] };
  await tx
    .update(dailyBalanceProgress)
    .set({
      pendingDbTransactionId: row.dbTransactionId,
      pendingSequenceNo: row.seq,
      updatedAt: sql`now()`,
    })
    .where(eq(dailyBalanceProgress.organizationId, org));
  return { n: row.n, touched: row.touched };
}

async function evaluateMonitors(
  ctx: ServiceContext,
  touched: readonly { book: string; account: string; asset: string }[],
): Promise<number> {
  if (!touched.length) return 0;
  const monitors = await ctx.tx
    .select()
    .from(monitor)
    .where(and(eq(monitor.organizationId, ctx.organizationId), eq(monitor.active, true)));
  if (!monitors.length) return 0;
  let crossed = 0;
  for (const m of monitors) {
    const accounts = [
      ...new Set(
        touched
          .filter(
            (t) =>
              t.book === m.book && t.asset === m.asset && t.account.startsWith(m.accountPrefix),
          )
          .map((t) => t.account),
      ),
    ];
    if (!accounts.length) continue;
    const balances = await readBalances(ctx.tx, {
      organizationId: ctx.organizationId,
      book: m.book,
      asset: m.asset,
      accounts,
    });
    const states = await ctx.tx
      .select()
      .from(monitorState)
      .where(
        and(
          eq(monitorState.organizationId, ctx.organizationId),
          eq(monitorState.monitorId, m.id),
          inArray(monitorState.account, accounts),
        ),
      );
    const threshold = BigInt(m.threshold);
    for (const accountAddress of accounts) {
      const b = balances.find((x) => x.account === accountAddress);
      const value = m.balancePart === 'posted' ? (b?.posted ?? 0n) : (b?.available ?? 0n);
      const met = m.operator === 'gte' ? value >= threshold : value <= threshold;
      const before = states.find((s) => s.account === accountAddress)?.isMet ?? false;
      if (met === before) continue;
      await ctx.tx
        .insert(monitorState)
        .values({
          organizationId: ctx.organizationId,
          monitorId: m.id,
          account: accountAddress,
          isMet: met,
        })
        .onConflictDoUpdate({
          target: [monitorState.monitorId, monitorState.account],
          set: { isMet: met },
        });
      if (met) {
        crossed++;
        await ctx.emit(balanceThresholdCrossed, {
          monitorId: m.id,
          book: m.book,
          account: accountAddress,
          asset: m.asset,
          part: m.balancePart,
          operator: m.operator,
          threshold: m.threshold,
          balance: value.toString(),
        });
      }
    }
  }
  return crossed;
}

export async function rollup(ctx: ServiceContext, batchSize = 10_000): Promise<RollupResult> {
  const [lock] = await query<{ ok: boolean }>(
    ctx.tx,
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(['rollup', ctx.organizationId])}, 0)) AS ok`,
  );
  if (!lock?.ok) {
    return { postings: 0, holdLines: 0, expiredHolds: 0, thresholdsCrossed: 0, busy: true };
  }
  await ctx.tx
    .insert(dailyBalanceProgress)
    .values({ organizationId: ctx.organizationId })
    .onConflictDoNothing();
  await syncDimensions(ctx);
  const expiredHolds = await expireHolds(ctx);
  const postings = await rollPostings(ctx, batchSize);
  const pending = await rollPending(ctx, batchSize);
  const touched = [...postings.touched, ...pending.touched];
  const thresholdsCrossed = await evaluateMonitors(ctx, touched);
  return {
    postings: postings.n,
    holdLines: pending.n,
    expiredHolds,
    thresholdsCrossed,
    busy: false,
  };
}
