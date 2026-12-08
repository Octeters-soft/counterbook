// SPDX-License-Identifier: MIT
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import {
  Conflict,
  IdempotencyKeyReused,
  IdempotencyResponseErased,
  ValidationFailed,
} from './errors.js';
import { canonicalJson, sha256, tag, untag } from './json.js';
import type { Actor, AnyPgDatabase, DbTransaction } from './plugin.js';
import { processedRequest } from './schema.js';

const KEY = /^[\x21-\x7e]{1,255}$/;

export function assertIdempotencyKey(key: string): void {
  if (!KEY.test(key)) {
    throw new ValidationFailed({
      issues: [
        {
          path: ['idempotencyKey'],
          message: 'Idempotency keys are 1-255 printable ASCII characters without spaces',
          code: 'invalid_format',
        },
      ],
    });
  }
}

export type IdempotencyLookup = { kind: 'replay'; output: unknown } | { kind: 'proceed' };

export async function claimIdempotencyKey(
  tx: DbTransaction,
  args: {
    organizationId: string;
    key: string;
    service: string;
    actor: Actor;
    input: unknown;
    retentionMs: number;
  },
): Promise<IdempotencyLookup> {
  const hash = sha256(canonicalJson(args.input));
  const actorJson = canonicalJson(args.actor);
  const expiresAt = new Date(Date.now() + args.retentionMs);
  const inserted = await tx
    .insert(processedRequest)
    .values({
      organizationId: args.organizationId,
      key: args.key,
      service: args.service,
      actor: args.actor,
      requestHash: hash,
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ key: processedRequest.key });
  if (inserted.length === 1) return { kind: 'proceed' };

  const match = and(
    eq(processedRequest.organizationId, args.organizationId),
    eq(processedRequest.key, args.key),
  );
  const [row] = await tx
    .select({
      service: processedRequest.service,
      actor: processedRequest.actor,
      requestHash: processedRequest.requestHash,
      response: processedRequest.response,
      completed: processedRequest.isCompleted,
      erasedAt: processedRequest.erasedAt,
      expired: sql<boolean>`${processedRequest.expiresAt} < now()`,
    })
    .from(processedRequest)
    .where(match)
    .for('update');
  if (!row) return { kind: 'proceed' };

  if (row.expired) {
    await tx
      .update(processedRequest)
      .set({
        service: args.service,
        actor: args.actor,
        requestHash: hash,
        response: null,
        isCompleted: false,
        personalDataSubjects: [],
        erasedAt: null,
        createdAt: sql`now()`,
        expiresAt,
      })
      .where(match);
    return { kind: 'proceed' };
  }
  if (
    row.service !== args.service ||
    row.requestHash !== hash ||
    canonicalJson(row.actor) !== actorJson
  ) {
    throw new IdempotencyKeyReused({ key: args.key });
  }
  if (!row.completed) {
    throw new Conflict({ reason: 'idempotency_key_in_progress' });
  }
  if (row.erasedAt !== null) throw new IdempotencyResponseErased({ key: args.key });
  return { kind: 'replay', output: untag(row.response) };
}

export async function completeIdempotencyKey(
  tx: DbTransaction,
  args: {
    organizationId: string;
    key: string;
    output: unknown;
    personalDataSubjects?: readonly string[];
  },
): Promise<void> {
  await tx
    .update(processedRequest)
    .set({
      response: tag(args.output) ?? null,
      isCompleted: true,
      personalDataSubjects: [...(args.personalDataSubjects ?? [])].sort(),
    })
    .where(
      and(
        eq(processedRequest.organizationId, args.organizationId),
        eq(processedRequest.key, args.key),
      ),
    );
}

export async function cleanupIdempotency(db: AnyPgDatabase, batchSize = 10_000): Promise<number> {
  const ctid = sql`ctid`;
  let total = 0;
  for (;;) {
    const deleted = await db
      .delete(processedRequest)
      .where(
        inArray(
          ctid,
          db
            .select({ ctid })
            .from(processedRequest)
            .where(lt(processedRequest.expiresAt, sql`now()`))
            .limit(batchSize),
        ),
      )
      .returning({ key: processedRequest.key });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
}
