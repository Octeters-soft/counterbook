// SPDX-License-Identifier: MIT
import { errorSummary } from './describe-error.js';
import {
  and,
  asc,
  count,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  ne,
  notExists,
  sql,
} from 'drizzle-orm';
import type { AnyColumn, SQL } from 'drizzle-orm';
import { query, rowCount } from './db.js';
import { tag, untag } from './json.js';
import { eventDelivery, eventLog } from './schema.js';
import { pgPreparedXacts, pgStatActivity } from './system-tables.js';
import type {
  Actor,
  AnyPgDatabase,
  AsyncListenerContext,
  DbTransaction,
  EmittedEvent,
  Logger,
} from './plugin.js';
import { deliveryFailed } from './points.js';
import type { AsyncListenerEntry, Registry } from './registry.js';
import { uuidv7 } from './ids.js';

export const NOTIFY_CHANNEL = 'cb_core_outbox';

export const snapshotHorizon: SQL = sql`pg_snapshot_xmin(pg_current_snapshot())`;

export function belowHorizon(dbTransactionId: AnyColumn | SQL): SQL {
  return sql`${dbTransactionId} < pg_snapshot_xmin(pg_current_snapshot())`;
}

export interface CommitCursor {
  readonly dbTransactionId: string;
  readonly seq: bigint;
}

export function afterCursor(
  dbTransactionId: AnyColumn | SQL,
  seq: AnyColumn | SQL,
  cursor: CommitCursor,
): SQL {
  return sql`(${dbTransactionId}, ${seq}) > (${cursor.dbTransactionId}::xid8, ${cursor.seq.toString()}::bigint)`;
}

export interface InsertedEvent extends EmittedEvent {
  readonly dbTransactionId: string;
  readonly seq: bigint;
}

export async function insertEvent(
  tx: DbTransaction,
  registry: Registry,
  args: {
    type: string;
    version: number;
    organizationId: string;
    payload: unknown;
    actor: Actor;
    callId: string;
  },
): Promise<InsertedEvent> {
  const id = uuidv7();
  const [row] = await tx
    .insert(eventLog)
    .values({
      id,
      organizationId: args.organizationId,
      type: args.type,
      version: args.version,
      payload: tag(args.payload) ?? null,
      actor: args.actor,
      callId: args.callId,
    })
    .returning({
      occurredAt: eventLog.occurredAt,
      dbTransactionId: eventLog.dbTransactionId,
      seq: eventLog.sequenceNo,
    });
  if (!row) throw new Error('outbox insert returned no row');
  const listeners = registry.asyncListeners(args.type).map((l) => l.id);
  if (listeners.length) {
    await tx.insert(eventDelivery).values(
      listeners.map((listenerId) => ({
        listenerId,
        eventId: id,
        organizationId: args.organizationId,
        dbTransactionId: row.dbTransactionId,
        sequenceNo: row.seq,
      })),
    );
    await tx.execute(sql`SELECT pg_notify(${NOTIFY_CHANNEL}, '')`);
  }
  return {
    id,
    type: args.type,
    version: args.version,
    organizationId: args.organizationId,
    payload: args.payload,
    actor: args.actor,
    callId: args.callId,
    occurredAt: row.occurredAt,
    dbTransactionId: row.dbTransactionId,
    seq: row.seq,
  };
}

export interface DispatcherOptions {
  readonly pollIntervalMs?: number;
  readonly maxAttempts?: number;
  readonly backoffBaseMs?: number;
  readonly stallWarningAfterMs?: number;
}

export interface EventLag {
  readonly heldBackDeliveries: number;
  readonly pendingDeliveries: number;
  readonly oldestPendingAgeSeconds: number | null;
  readonly oldestBlockingTransaction: {
    readonly kind: 'session' | 'prepared';
    readonly pid: number | null;
    readonly gid: string | null;
    readonly state: string | null;
    readonly ageSeconds: number;
  } | null;
}

interface HeadRow {
  listenerId: string;
  organizationId: string;
  eventId: string;
  attempts: number;
  due: boolean;
}

const pending = eq(eventDelivery.status, 'pending');

export type AsyncContextFactory = (
  listener: AsyncListenerEntry,
  event: EmittedEvent,
  attempt: number,
) => AsyncListenerContext;

export class Dispatcher {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private wakeRequested = false;
  private listenClient: { release(): void; query(q: string): Promise<unknown> } | undefined;
  private lastStallWarning = 0;
  private readonly opts: Required<DispatcherOptions>;

  constructor(
    private readonly db: AnyPgDatabase,
    private readonly registry: Registry,
    private readonly makeContext: AsyncContextFactory,
    private readonly log: Logger,
    options: DispatcherOptions = {},
  ) {
    this.opts = {
      pollIntervalMs: options.pollIntervalMs ?? 1000,
      maxAttempts: options.maxAttempts ?? 10,
      backoffBaseMs: options.backoffBaseMs ?? 1000,
      stallWarningAfterMs: options.stallWarningAfterMs ?? 30_000,
    };
  }

  get started(): boolean {
    return this.timer !== undefined;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.wake();
    }, this.opts.pollIntervalMs);
    this.timer.unref();
    await this.listen();
    this.wake();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.listenClient) {
      await this.listenClient.query(`UNLISTEN ${NOTIFY_CHANNEL}`).catch(() => undefined);
      this.listenClient.release();
      this.listenClient = undefined;
    }
    await this.running;
  }

  private isWakeRequested(): boolean {
    return this.wakeRequested;
  }

  wake(): void {
    if (this.running) {
      this.wakeRequested = true;
      return;
    }
    this.running = (async () => {
      try {
        do {
          this.wakeRequested = false;
          let attempted = 1;
          while (attempted > 0) attempted = (await this.pass({ ignoreBackoff: false })).attempted;
          await this.checkStall();
        } while (this.isWakeRequested());
      } catch (err) {
        this.log.error('outbox dispatcher pass failed', { error: errorText(err) });
      } finally {
        this.running = undefined;
      }
    })();
  }

  async drain(
    options: { ignoreBackoff?: boolean; waitForHorizonMs?: number } = {},
  ): Promise<number> {
    await this.running;
    const ignoreBackoff = options.ignoreBackoff ?? false;
    const deadline = Date.now() + (options.waitForHorizonMs ?? 2000);
    let total = 0;
    for (;;) {
      // Asked before the pass, not after: the snapshot horizon only moves forward, so a delivery
      // held back now is either delivered by the pass or still held back after it. Asked after,
      // an older transaction that commits between the two would release the delivery unseen and
      // `drain` would return with it undelivered.
      const heldBack = (await this.heldBackDue(ignoreBackoff)) > 0;
      const { attempted, skipped } = await this.pass({ ignoreBackoff });
      total += attempted;
      if (attempted > 0) continue;
      const waiting = skipped > 0 || heldBack;
      if (!waiting || Date.now() >= deadline) return total;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private async heldBackDue(ignoreBackoff: boolean): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(eventDelivery)
      .where(
        and(
          pending,
          gte(eventDelivery.dbTransactionId, snapshotHorizon),
          ignoreBackoff ? undefined : lte(eventDelivery.nextAttemptAt, sql`now()`),
        ),
      );
    return row?.n ?? 0;
  }

  private async pass(opts: {
    ignoreBackoff: boolean;
  }): Promise<{ attempted: number; skipped: number }> {
    // The head of every (listener, organization) queue, then the first 200 that are due. Filtering
    // after DISTINCT ON keeps queues still in backoff from crowding due ones out of the batch.
    const all = this.db
      .selectDistinctOn([eventDelivery.listenerId, eventDelivery.organizationId], {
        listenerId: eventDelivery.listenerId,
        organizationId: eventDelivery.organizationId,
        eventId: eventDelivery.eventId,
        attempts: eventDelivery.attempts,
        due: sql<boolean>`${eventDelivery.nextAttemptAt} <= now()`.as('due'),
      })
      .from(eventDelivery)
      .where(and(pending, belowHorizon(eventDelivery.dbTransactionId)))
      .orderBy(
        eventDelivery.listenerId,
        eventDelivery.organizationId,
        eventDelivery.dbTransactionId,
        eventDelivery.sequenceNo,
      )
      .as('heads');
    const heads: HeadRow[] = await this.db
      .select()
      .from(all)
      .where(opts.ignoreBackoff ? undefined : sql`${all.due}`)
      .limit(200);
    let attempted = 0;
    let skipped = 0;
    for (const head of heads) {
      const listener = this.registry.allAsyncListeners.get(head.listenerId);
      if (!listener) continue;
      if (await this.deliver(listener, head)) attempted++;
      else skipped++;
    }
    return { attempted, skipped };
  }

  private async deliver(listener: AsyncListenerEntry, head: HeadRow): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const lockKey = `${listener.id}|${head.organizationId}`;
      const [lock] = await query<{ locked: boolean }>(
        tx,
        sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked`,
      );
      if (!lock?.locked) return false;
      const [current] = await tx
        .select({ eventId: eventDelivery.eventId, attempts: eventDelivery.attempts })
        .from(eventDelivery)
        .where(
          and(
            eq(eventDelivery.listenerId, listener.id),
            eq(eventDelivery.organizationId, head.organizationId),
            pending,
            belowHorizon(eventDelivery.dbTransactionId),
          ),
        )
        .orderBy(asc(eventDelivery.dbTransactionId), asc(eventDelivery.sequenceNo))
        .limit(1);
      if (current?.eventId !== head.eventId) return false;
      const [row] = await tx.select().from(eventLog).where(eq(eventLog.id, head.eventId));
      if (!row) return false;
      const event: EmittedEvent = {
        id: row.id,
        type: row.type,
        version: row.version,
        organizationId: row.organizationId,
        payload: untag(row.payload),
        actor: row.actor as Actor,
        callId: row.callId,
        occurredAt: row.occurredAt,
      };
      const attempt = current.attempts + 1;
      const thisDelivery = and(
        eq(eventDelivery.listenerId, listener.id),
        eq(eventDelivery.eventId, event.id),
      );
      try {
        await listener.handler(event, this.makeContext(listener, event, attempt));
        await tx
          .update(eventDelivery)
          .set({ status: 'done', attempts: attempt, lastError: null, updatedAt: sql`now()` })
          .where(thisDelivery);
      } catch (err) {
        const message = errorText(err);
        if (attempt >= this.opts.maxAttempts) {
          await tx
            .update(eventDelivery)
            .set({ status: 'dead', attempts: attempt, lastError: message, updatedAt: sql`now()` })
            .where(thisDelivery);
          this.log.error('async delivery dead', {
            listener: listener.id,
            event: event.id,
            error: message,
          });
          if (event.type !== deliveryFailed.type) {
            await insertEvent(tx, this.registry, {
              type: deliveryFailed.type,
              version: deliveryFailed.version,
              organizationId: event.organizationId,
              payload: {
                listenerId: listener.id,
                eventId: event.id,
                eventType: event.type,
                attempts: attempt,
                lastError: message,
              },
              actor: { type: 'system', reason: 'core.dispatcher' },
              callId: event.callId,
            });
          }
        } else {
          const delay = Math.min(this.opts.backoffBaseMs * 2 ** (attempt - 1), 3_600_000);
          const jittered = Math.round(delay * (0.5 + Math.random() / 2));
          await tx
            .update(eventDelivery)
            .set({
              attempts: attempt,
              lastError: message,
              updatedAt: sql`now()`,
              nextAttemptAt: sql`now() + make_interval(secs => ${jittered / 1000})`,
            })
            .where(thisDelivery);
          this.log.warn('async delivery failed; will retry', {
            listener: listener.id,
            event: event.id,
            attempt,
            error: message,
          });
        }
      }
      return true;
    });
  }

  async lag(): Promise<EventLag> {
    const [counts] = await this.db
      .select({
        pending: count(),
        held: count(
          sql`CASE WHEN ${gte(eventDelivery.dbTransactionId, snapshotHorizon)} THEN 1 END`,
        ),
        oldest: sql<number | null>`extract(epoch FROM now() - min(${eventLog.occurredAt}))::float8`,
      })
      .from(eventDelivery)
      .innerJoin(eventLog, eq(eventLog.id, eventDelivery.eventId))
      .where(pending);
    const [session] = await this.db
      .select({
        pid: pgStatActivity.pid,
        state: pgStatActivity.state,
        age: sql<number>`extract(epoch FROM now() - ${pgStatActivity.xactStart})::float8`,
      })
      .from(pgStatActivity)
      .where(
        and(
          isNotNull(pgStatActivity.backendXid),
          ne(pgStatActivity.pid, sql`pg_backend_pid()`),
          isNotNull(pgStatActivity.xactStart),
        ),
      )
      .orderBy(pgStatActivity.xactStart)
      .limit(1);
    const [prepared] = await this.db
      .select({
        gid: pgPreparedXacts.gid,
        age: sql<number>`extract(epoch FROM now() - ${pgPreparedXacts.prepared})::float8`,
      })
      .from(pgPreparedXacts)
      .orderBy(pgPreparedXacts.prepared)
      .limit(1);
    const blocking =
      prepared && (!session || prepared.age > session.age)
        ? {
            kind: 'prepared' as const,
            pid: null,
            gid: prepared.gid,
            state: null,
            ageSeconds: prepared.age,
          }
        : session
          ? {
              kind: 'session' as const,
              pid: session.pid,
              gid: null,
              state: session.state,
              ageSeconds: session.age,
            }
          : null;
    return {
      heldBackDeliveries: counts?.held ?? 0,
      pendingDeliveries: counts?.pending ?? 0,
      oldestPendingAgeSeconds: counts?.oldest ?? null,
      oldestBlockingTransaction: blocking,
    };
  }

  private async checkStall(): Promise<void> {
    if (Date.now() - this.lastStallWarning < 60_000) return;
    const lag = await this.lag();
    const blocking = lag.oldestBlockingTransaction;
    if (
      lag.heldBackDeliveries > 0 &&
      blocking &&
      blocking.ageSeconds * 1000 > this.opts.stallWarningAfterMs
    ) {
      this.lastStallWarning = Date.now();
      this.log.warn('outbox delivery is held back by a long-running transaction', { ...lag });
    }
  }

  private async listen(): Promise<void> {
    const client = (this.db as unknown as { $client?: unknown }).$client;
    if (!isPgPool(client)) return;
    try {
      const conn = await client.connect();
      conn.on('notification', () => {
        this.wake();
      });
      await conn.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.listenClient = conn;
    } catch (err) {
      this.log.warn('LISTEN failed; falling back to polling', { error: errorText(err) });
    }
  }
}

interface PgPoolLike {
  connect(): Promise<{
    on(event: 'notification', cb: () => void): void;
    query(q: string): Promise<unknown>;
    release(): void;
  }>;
  totalCount: number;
}

function isPgPool(x: unknown): x is PgPoolLike {
  return (
    typeof x === 'object' &&
    x !== null &&
    typeof (x as { connect?: unknown }).connect === 'function' &&
    typeof (x as { totalCount?: unknown }).totalCount === 'number'
  );
}

export async function cleanupOutbox(
  db: AnyPgDatabase,
  retentionMs: number,
  batchSize = 10_000,
): Promise<number> {
  let total = 0;
  for (;;) {
    const n = rowCount(
      await db.delete(eventLog).where(
        inArray(
          eventLog.id,
          db
            .select({ id: eventLog.id })
            .from(eventLog)
            .where(
              and(
                lt(eventLog.occurredAt, sql`now() - make_interval(secs => ${retentionMs / 1000})`),
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(eventDelivery)
                    .where(and(eq(eventDelivery.eventId, eventLog.id), pending)),
                ),
              ),
            )
            .limit(batchSize),
        ),
      ),
    );
    total += n;
    if (n < batchSize) return total;
  }
}

/** One line for logs and `last_error`, without query parameters. */
export function errorText(err: unknown): string {
  return errorSummary(err);
}
