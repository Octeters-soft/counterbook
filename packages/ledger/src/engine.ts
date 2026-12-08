// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { canonicalJson, NotFound, uuidv7, ValidationFailed } from '@counterbook/core';
import type { AnySchema, DbTransaction, ServiceContext } from '@counterbook/core';
import { allocate } from '@counterbook/core/money';
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { readBalances } from './balances.js';
import {
  accountRulesPoint,
  booksPoint,
  clockPoint,
  holdCommitted,
  holdCreated,
  holdVoided,
  isAddress,
  isAsset,
  LedgerAlreadyReversed,
  LedgerBookUnknown,
  LedgerBoundsExceeded,
  LedgerHoldExceeded,
  LedgerHoldExpired,
  LedgerHoldNotPending,
  LedgerInvalidAccount,
  LedgerInvalidAsset,
  LedgerMetadataInvalid,
  LedgerReferenceReused,
  LedgerUnbalanced,
  matchesPattern,
  postingGuardsPoint,
  transactionPosted,
  transactionReversed,
} from './model.js';
import type {
  Bounds,
  HoldOutput,
  LedgerBook,
  Proposal,
  ProposalKind,
  ProposedEntry,
  TransactionOutput,
} from './model.js';
import {
  ledgerAccount,
  bookChainHead,
  hold,
  holdHistory,
  ledgerTransaction,
  transactionMetadataHistory,
  holdLine,
  posting,
  referenceRegistry,
} from './schema.js';

export interface EntryLike {
  readonly account: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly dimensions?: Readonly<Record<string, string>> | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/** The organization's current date: from the last `ledger.clock` contribution, else UTC. */
export async function today(ctx: ServiceContext): Promise<string> {
  const clock = ctx.extensions(clockPoint).at(-1);
  if (clock) return clock.today(ctx);
  return new Date().toISOString().slice(0, 10);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function resolveBook(ctx: ServiceContext, id: string): LedgerBook {
  const matches = ctx.extensions(booksPoint).filter((b) => b.id === id);
  const last = matches.at(-1);
  if (!last) throw new LedgerBookUnknown({ book: id });
  return last;
}

function checkMetadata(schema: AnySchema | undefined, value: unknown, target: string): void {
  if (!schema) return;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new LedgerMetadataInvalid({
      target,
      issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    });
  }
}

export function normalizeEntries(
  book: LedgerBook,
  entries: readonly EntryLike[],
  options: { requireBalanced: boolean } = { requireBalanced: true },
): ProposedEntry[] {
  if (entries.length < 2 && options.requireBalanced) {
    throw new ValidationFailed({
      issues: [
        { path: ['entries'], message: 'At least two entries are required', code: 'too_small' },
      ],
    });
  }
  const sums = new Map<string, bigint>();
  const out: ProposedEntry[] = [];
  for (const [i, e] of entries.entries()) {
    if (!isAsset(e.asset)) throw new LedgerInvalidAsset({ asset: e.asset });
    if (!isAddress(e.account)) throw new LedgerInvalidAccount({ account: e.account });
    if (e.amount === 0n) {
      throw new ValidationFailed({
        issues: [
          {
            path: ['entries', i, 'amount'],
            message: 'Amounts must not be zero',
            code: 'invalid_value',
          },
        ],
      });
    }
    checkMetadata(book.metadata?.posting, e.metadata ?? {}, `entries.${i}.metadata`);
    sums.set(e.asset, (sums.get(e.asset) ?? 0n) + e.amount);
    out.push({
      account: e.account,
      asset: e.asset,
      amount: e.amount,
      dimensions: e.dimensions ?? {},
      metadata: e.metadata ?? {},
    });
  }
  for (const [asset, sum] of sums) {
    if (sum !== 0n) throw new LedgerUnbalanced({ asset, sum: sum.toString() });
  }
  return out;
}

export function contentHash(kind: ProposalKind, content: unknown): string {
  return sha256(canonicalJson({ kind, content }));
}

type ClaimResult = { kind: 'new' } | { kind: 'replay'; targetId: string };

export async function claimReference(
  ctx: ServiceContext,
  args: { book: string; reference: string; kind: ProposalKind; targetId: string; hash: string },
): Promise<ClaimResult> {
  const inserted = await ctx.tx
    .insert(referenceRegistry)
    .values({
      organizationId: ctx.organizationId,
      book: args.book,
      reference: args.reference,
      kind: args.kind as 'post',
      targetId: args.targetId,
      contentHash: args.hash,
    })
    .onConflictDoNothing()
    .returning({ targetId: referenceRegistry.targetId });
  if (inserted.length) return { kind: 'new' };
  const [row] = await ctx.tx
    .select()
    .from(referenceRegistry)
    .where(
      and(
        eq(referenceRegistry.organizationId, ctx.organizationId),
        eq(referenceRegistry.book, args.book),
        eq(referenceRegistry.reference, args.reference),
      ),
    );
  if (!row || row.kind !== args.kind || row.contentHash !== args.hash) {
    throw new LedgerReferenceReused({ book: args.book, reference: args.reference });
  }
  return { kind: 'replay', targetId: row.targetId };
}

export async function runGuards(ctx: ServiceContext, proposal: Proposal): Promise<void> {
  for (const guard of ctx.extensions(postingGuardsPoint)) {
    if (guard.books && !guard.books.includes(proposal.book)) continue;
    await guard.check(ctx, proposal);
  }
}

export type PendingDelta = ProposedEntry & { readonly direction?: 'in' | 'out' };

interface Delta {
  posted: bigint;
  pendingIn: bigint;
  pendingOut: bigint;
}

function parseBounds(value: unknown): Bounds | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as { min?: string; max?: string };
  return {
    min: v.min === undefined ? undefined : BigInt(v.min),
    max: v.max === undefined ? undefined : BigInt(v.max),
  };
}

export async function enforceBounds(
  ctx: ServiceContext,
  book: string,
  posted: readonly ProposedEntry[],
  pending: readonly PendingDelta[],
): Promise<void> {
  const deltas = new Map<string, Delta & { account: string; asset: string }>();
  const touch = (e: ProposedEntry) => {
    const key = JSON.stringify([e.account, e.asset]);
    let d = deltas.get(key);
    if (!d) {
      d = { account: e.account, asset: e.asset, posted: 0n, pendingIn: 0n, pendingOut: 0n };
      deltas.set(key, d);
    }
    return d;
  };
  for (const e of posted) touch(e).posted += e.amount;
  for (const e of pending) {
    const d = touch(e);
    if ((e.direction ?? (e.amount > 0n ? 'in' : 'out')) === 'in') d.pendingIn += e.amount;
    else d.pendingOut += e.amount;
  }

  const addresses = [...new Set([...deltas.values()].map((d) => d.account))];
  await ctx.tx
    .insert(ledgerAccount)
    .values(
      addresses.map((address) => ({
        organizationId: ctx.organizationId,
        book,
        accountPath: address,
      })),
    )
    .onConflictDoNothing();
  const explicit = await ctx.tx
    .select({ address: ledgerAccount.accountPath, bounds: ledgerAccount.balanceLimits })
    .from(ledgerAccount)
    .where(
      and(
        eq(ledgerAccount.organizationId, ctx.organizationId),
        eq(ledgerAccount.book, book),
        inArray(ledgerAccount.accountPath, addresses),
        isNotNull(ledgerAccount.balanceLimits),
      ),
    );
  const explicitBounds = new Map(explicit.map((r) => [r.address, parseBounds(r.bounds)]));
  const rules = ctx.extensions(accountRulesPoint).filter((r) => r.book === book);

  const bounded: (Delta & { account: string; asset: string; bounds: Bounds })[] = [];
  for (const d of deltas.values()) {
    const bounds =
      explicitBounds.get(d.account) ??
      rules.find(
        (r) =>
          matchesPattern(r.pattern, d.account) &&
          (r.asset === undefined || r.asset === d.asset || matchesPattern(r.asset, d.asset)),
      )?.bounds;
    if (!bounds) continue;
    const down = d.posted + d.pendingOut;
    const up = d.posted + d.pendingIn;
    if ((down < 0n && bounds.min !== undefined) || (up > 0n && bounds.max !== undefined)) {
      bounded.push({ ...d, bounds });
    }
  }
  if (!bounded.length) return;

  const lockKeys = bounded
    .map((b) => JSON.stringify(['bound', ctx.organizationId, book, b.account, b.asset]))
    .sort();
  for (const key of lockKeys) {
    await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }

  const balances = await readBalances(ctx.tx, {
    organizationId: ctx.organizationId,
    book,
    pairs: bounded.map((b) => ({ account: b.account, asset: b.asset })),
  });
  for (const b of bounded) {
    const current = balances.find((x) => x.account === b.account && x.asset === b.asset);
    const posted0 = current?.posted ?? 0n;
    const available = posted0 + (current?.pendingOut ?? 0n) + b.posted + b.pendingOut;
    const upper = posted0 + (current?.pendingIn ?? 0n) + b.posted + b.pendingIn;
    if (b.bounds.min !== undefined && b.posted + b.pendingOut < 0n && available < b.bounds.min) {
      throw new LedgerBoundsExceeded({
        book,
        account: b.account,
        asset: b.asset,
        bound: 'min',
        limit: b.bounds.min.toString(),
        resulting: available.toString(),
      });
    }
    if (b.bounds.max !== undefined && b.posted + b.pendingIn > 0n && upper > b.bounds.max) {
      throw new LedgerBoundsExceeded({
        book,
        account: b.account,
        asset: b.asset,
        bound: 'max',
        limit: b.bounds.max.toString(),
        resulting: upper.toString(),
      });
    }
  }
}

function wireEntries(entries: readonly ProposedEntry[]) {
  return entries.map((e) => ({ account: e.account, asset: e.asset, amount: e.amount.toString() }));
}

async function chainHash(
  ctx: ServiceContext,
  book: string,
  content: unknown,
): Promise<{ chainPosition: bigint; chainHash: string }> {
  await ctx.tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['chain', ctx.organizationId, book])}, 0))`,
  );
  const [head] = await ctx.tx
    .select()
    .from(bookChainHead)
    .where(and(eq(bookChainHead.organizationId, ctx.organizationId), eq(bookChainHead.book, book)));
  const chainPosition = (head?.chainPosition ?? 0n) + 1n;
  const chainHash = sha256(`${head?.chainHash ?? ''}${canonicalJson(content)}`);
  await ctx.tx
    .insert(bookChainHead)
    .values({ organizationId: ctx.organizationId, book, chainPosition, chainHash })
    .onConflictDoUpdate({
      target: [bookChainHead.organizationId, bookChainHead.book],
      set: { chainPosition, chainHash },
    });
  return { chainPosition, chainHash };
}

export function chainContent(t: {
  id: string;
  book: string;
  reference: string;
  effectiveDate: string;
  metadata: unknown;
  reversalOfId: string | null;
  holdId: string | null;
  entries: readonly { account: string; asset: string; amount: bigint; dimensions: unknown }[];
}): unknown {
  return {
    id: t.id,
    book: t.book,
    reference: t.reference,
    effectiveDate: t.effectiveDate,
    metadata: t.metadata,
    reversalOfId: t.reversalOfId,
    holdId: t.holdId,
    entries: t.entries.map((e) => ({
      account: e.account,
      asset: e.asset,
      amount: e.amount,
      dimensions: e.dimensions,
    })),
  };
}

async function insertTransaction(
  ctx: ServiceContext,
  book: LedgerBook,
  t: {
    id: string;
    reference: string;
    effectiveDate: string;
    metadata: Record<string, unknown>;
    reversalOfId: string | null;
    holdId: string | null;
    entries: readonly ProposedEntry[];
  },
): Promise<void> {
  const chain = book.hashChain
    ? await chainHash(ctx, book.id, chainContent({ ...t, book: book.id }))
    : null;
  await ctx.tx.insert(ledgerTransaction).values({
    id: t.id,
    organizationId: ctx.organizationId,
    book: book.id,
    reference: t.reference,
    effectiveDate: t.effectiveDate,
    metadata: t.metadata,
    reversalOfId: t.reversalOfId,
    holdId: t.holdId,
    chainPosition: chain?.chainPosition ?? null,
    chainHash: chain?.chainHash ?? null,
    actor: ctx.actor,
    callId: ctx.callId,
  });
  await ctx.tx.insert(posting).values(
    t.entries.map((e) => ({
      transactionId: t.id,
      organizationId: ctx.organizationId,
      book: book.id,
      account: e.account,
      asset: e.asset,
      amount: e.amount,
      effectiveDate: t.effectiveDate,
      dimensions: e.dimensions,
      metadata: e.metadata,
    })),
  );
  await ctx.emit(transactionPosted, {
    transactionId: t.id,
    book: book.id,
    reference: t.reference,
    effectiveDate: t.effectiveDate,
    holdId: t.holdId,
    reversalOfId: t.reversalOfId,
    entries: wireEntries(t.entries),
  });
}

export async function loadTransactions(
  tx: DbTransaction,
  organizationId: string,
  ids: readonly string[],
): Promise<TransactionOutput[]> {
  if (!ids.length) return [];
  const rows = await tx
    .select()
    .from(ledgerTransaction)
    .where(
      and(
        eq(ledgerTransaction.organizationId, organizationId),
        inArray(ledgerTransaction.id, [...ids]),
      ),
    );
  const entries = await tx
    .select()
    .from(posting)
    .where(
      and(eq(posting.organizationId, organizationId), inArray(posting.transactionId, [...ids])),
    )
    .orderBy(asc(posting.sequenceNo));
  const reversals = await tx
    .select({ id: ledgerTransaction.id, reversalOfId: ledgerTransaction.reversalOfId })
    .from(ledgerTransaction)
    .where(
      and(
        eq(ledgerTransaction.organizationId, organizationId),
        inArray(ledgerTransaction.reversalOfId, [...ids]),
      ),
    );
  const revisions = await tx
    .selectDistinctOn([transactionMetadataHistory.transactionId], {
      transactionId: transactionMetadataHistory.transactionId,
      metadata: transactionMetadataHistory.metadata,
    })
    .from(transactionMetadataHistory)
    .where(
      and(
        eq(transactionMetadataHistory.organizationId, organizationId),
        inArray(transactionMetadataHistory.transactionId, [...ids]),
      ),
    )
    .orderBy(
      asc(transactionMetadataHistory.transactionId),
      desc(transactionMetadataHistory.createdAt),
      desc(transactionMetadataHistory.id),
    );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    return [
      {
        id: r.id,
        book: r.book,
        reference: r.reference,
        effectiveDate: r.effectiveDate,
        metadata: (revisions.find((v) => v.transactionId === id)?.metadata ?? r.metadata) as Record<
          string,
          unknown
        >,
        reversalOfId: r.reversalOfId,
        reversedById: reversals.find((v) => v.reversalOfId === id)?.id ?? null,
        holdId: r.holdId,
        hash: r.chainHash,
        createdAt: r.createdAt,
        entries: entries
          .filter((e) => e.transactionId === id)
          .map((e) => ({
            account: e.account,
            asset: e.asset,
            amount: e.amount,
            dimensions: e.dimensions as Record<string, string>,
            metadata: e.metadata as Record<string, unknown>,
          })),
      },
    ];
  });
}

async function loadTransaction(ctx: ServiceContext, id: string): Promise<TransactionOutput> {
  const [t] = await loadTransactions(ctx.tx, ctx.organizationId, [id]);
  if (!t) throw new NotFound({ entity: 'ledger.transaction', id });
  return t;
}

export interface PostInput {
  readonly book: string;
  readonly reference: string;
  readonly effectiveDate: string;
  readonly entries: readonly EntryLike[];
  readonly metadata?: Record<string, unknown> | undefined;
}

export async function post(ctx: ServiceContext, input: PostInput): Promise<TransactionOutput> {
  const book = resolveBook(ctx, input.book);
  const entries = normalizeEntries(book, input.entries);
  const metadata = input.metadata ?? {};
  checkMetadata(book.metadata?.transaction, metadata, 'metadata');
  const id = uuidv7();
  const claim = await claimReference(ctx, {
    book: book.id,
    reference: input.reference,
    kind: 'post',
    targetId: id,
    hash: contentHash('post', {
      effectiveDate: input.effectiveDate,
      entries,
      metadata,
    }),
  });
  if (claim.kind === 'replay') return loadTransaction(ctx, claim.targetId);

  await runGuards(ctx, {
    kind: 'post',
    book: book.id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    posted: entries,
    pending: [],
    metadata,
  });
  await enforceBounds(ctx, book.id, entries, []);
  await insertTransaction(ctx, book, {
    id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    metadata,
    reversalOfId: null,
    holdId: null,
    entries,
  });
  await ctx.audit({
    action: 'ledger.transaction.posted',
    entity: { type: 'ledger.transaction', id },
    data: { book: book.id, reference: input.reference },
  });
  return loadTransaction(ctx, id);
}

export async function reverse(
  ctx: ServiceContext,
  input: {
    transactionId: string;
    reference: string;
    effectiveDate?: string | undefined;
    metadata?: Record<string, unknown> | undefined;
  },
): Promise<TransactionOutput> {
  const original = await loadTransaction(ctx, input.transactionId);
  const book = resolveBook(ctx, original.book);
  const metadata = input.metadata ?? {};
  const entries: ProposedEntry[] = original.entries.map((e) => ({ ...e, amount: -e.amount }));
  const id = uuidv7();
  const claim = await claimReference(ctx, {
    book: book.id,
    reference: input.reference,
    kind: 'reverse',
    targetId: id,
    // Hash the date as requested, not as defaulted, so a retry after midnight still replays.
    hash: contentHash('reverse', {
      transactionId: original.id,
      effectiveDate: input.effectiveDate ?? null,
      metadata,
    }),
  });
  if (claim.kind === 'replay') return loadTransaction(ctx, claim.targetId);
  if (original.reversedById) throw new LedgerAlreadyReversed({ transactionId: original.id });
  const effectiveDate = input.effectiveDate ?? (await today(ctx));

  await runGuards(ctx, {
    kind: 'reverse',
    book: book.id,
    reference: input.reference,
    effectiveDate,
    posted: entries,
    pending: [],
    metadata,
    reversalOfId: original.id,
  });
  await enforceBounds(ctx, book.id, entries, []);
  try {
    await insertTransaction(ctx, book, {
      id,
      reference: input.reference,
      effectiveDate,
      metadata,
      reversalOfId: original.id,
      holdId: null,
      entries,
    });
  } catch (err) {
    if (pgUnique(err))
      throw new LedgerAlreadyReversed({ transactionId: original.id }, { cause: err });
    throw err;
  }
  await ctx.emit(transactionReversed, {
    transactionId: original.id,
    reversalId: id,
    book: book.id,
  });
  await ctx.audit({
    action: 'ledger.transaction.reversed',
    entity: { type: 'ledger.transaction', id: original.id },
    data: { reversalId: id },
  });
  return loadTransaction(ctx, id);
}

function pgUnique(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 5 && current; i++) {
    if (typeof current === 'object' && 'code' in current && current.code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function loadHold(
  tx: DbTransaction,
  organizationId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<HoldOutput | undefined> {
  const base = tx
    .select()
    .from(hold)
    .where(and(eq(hold.organizationId, organizationId), eq(hold.id, id)));
  const [row] = options.forUpdate ? await base.for('update') : await base;
  if (!row) return undefined;
  const entries = await tx
    .select()
    .from(holdLine)
    .where(eq(holdLine.holdId, id))
    .orderBy(asc(holdLine.sequenceNo));
  const originals = entries
    .filter((e) => e.kind === 'hold')
    .sort((a, b) => a.lineIndex - b.lineIndex);
  return {
    id: row.id,
    book: row.book,
    reference: row.reference,
    effectiveDate: row.effectiveDate,
    expiresAt: row.expiresAt,
    status: row.status,
    metadata: row.metadata as Record<string, unknown>,
    createdAt: row.createdAt,
    entries: originals.map((o) => ({
      account: o.account,
      asset: o.asset,
      amount: o.amount,
      dimensions: o.dimensions as Record<string, string>,
      metadata: o.metadata as Record<string, unknown>,
      remaining: entries
        .filter((e) => e.lineIndex === o.lineIndex)
        .reduce((s, e) => s + e.amount, 0n),
    })),
  };
}

async function requireHold(
  ctx: ServiceContext,
  id: string,
  forUpdate = false,
): Promise<HoldOutput> {
  const h = await loadHold(ctx.tx, ctx.organizationId, id, { forUpdate });
  if (!h) throw new NotFound({ entity: 'ledger.hold', id });
  return h;
}

interface PendingRow {
  readonly lineIndex: number;
  readonly entry: ProposedEntry;
  readonly direction: 'in' | 'out';
  readonly amount: bigint;
}

async function insertPending(
  ctx: ServiceContext,
  h: { id: string; book: string; effectiveDate: string },
  kind: 'hold' | 'release',
  rows: readonly PendingRow[],
): Promise<void> {
  const nonZero = rows.filter((r) => r.amount !== 0n);
  if (!nonZero.length) return;
  await ctx.tx.insert(holdLine).values(
    nonZero.map((r) => ({
      holdId: h.id,
      lineIndex: r.lineIndex,
      kind,
      organizationId: ctx.organizationId,
      book: h.book,
      account: r.entry.account,
      asset: r.entry.asset,
      direction: r.direction,
      amount: r.amount,
      effectiveDate: h.effectiveDate,
      dimensions: r.entry.dimensions,
      metadata: r.entry.metadata,
    })),
  );
}

export interface HoldInput extends PostInput {
  readonly expiresAt?: Date | undefined;
}

export async function createHold(ctx: ServiceContext, input: HoldInput): Promise<HoldOutput> {
  const book = resolveBook(ctx, input.book);
  const entries = normalizeEntries(book, input.entries);
  const metadata = input.metadata ?? {};
  checkMetadata(book.metadata?.transaction, metadata, 'metadata');
  const id = uuidv7();
  const claim = await claimReference(ctx, {
    book: book.id,
    reference: input.reference,
    kind: 'hold',
    targetId: id,
    hash: contentHash('hold', {
      effectiveDate: input.effectiveDate,
      entries,
      metadata,
      expiresAt: input.expiresAt?.toISOString() ?? null,
    }),
  });
  if (claim.kind === 'replay') return requireHold(ctx, claim.targetId);

  await runGuards(ctx, {
    kind: 'hold',
    book: book.id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    posted: [],
    pending: entries,
    metadata,
    holdId: id,
  });
  await enforceBounds(ctx, book.id, [], entries);
  await ctx.tx.insert(hold).values({
    id,
    organizationId: ctx.organizationId,
    book: book.id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    expiresAt: input.expiresAt ?? null,
    metadata,
    actor: ctx.actor,
    callId: ctx.callId,
  });
  await insertPending(
    ctx,
    { id, book: book.id, effectiveDate: input.effectiveDate },
    'hold',
    entries.map((entry, lineIndex) => ({
      lineIndex,
      entry,
      direction: entry.amount > 0n ? 'in' : 'out',
      amount: entry.amount,
    })),
  );
  await ctx.emit(holdCreated, {
    holdId: id,
    book: book.id,
    reference: input.reference,
    entries: wireEntries(entries),
  });
  await ctx.audit({ action: 'ledger.hold.created', entity: { type: 'ledger.hold', id } });
  return requireHold(ctx, id);
}

function assertPending(h: HoldOutput): void {
  if (h.status !== 'pending') throw new LedgerHoldNotPending({ holdId: h.id, status: h.status });
}

export function commitAmounts(
  h: HoldOutput,
  amounts: Readonly<Record<string, bigint>> | undefined,
): bigint[] {
  const result = h.entries.map(() => 0n);
  const assets = [...new Set(h.entries.map((e) => e.asset))];
  for (const asset of assets) {
    const idx = h.entries.flatMap((e, i) => (e.asset === asset ? [i] : []));
    const positive = idx.filter((i) => (h.entries[i]?.remaining ?? 0n) > 0n);
    const negative = idx.filter((i) => (h.entries[i]?.remaining ?? 0n) < 0n);
    const remainingPositive = positive.reduce((s, i) => s + (h.entries[i]?.remaining ?? 0n), 0n);
    const wanted = amounts === undefined ? remainingPositive : (amounts[asset] ?? 0n);
    if (wanted < 0n || wanted > remainingPositive) {
      throw new LedgerHoldExceeded({
        holdId: h.id,
        asset,
        remaining: remainingPositive.toString(),
      });
    }
    if (wanted === 0n) continue;
    const pos = allocate(
      wanted,
      positive.map((i) => h.entries[i]?.remaining ?? 0n),
    );
    const neg = allocate(
      -wanted,
      negative.map((i) => -(h.entries[i]?.remaining ?? 0n)),
    );
    positive.forEach((i, k) => (result[i] = pos[k] ?? 0n));
    negative.forEach((i, k) => (result[i] = neg[k] ?? 0n));
  }
  return result;
}

export async function commitHold(
  ctx: ServiceContext,
  input: {
    holdId: string;
    reference: string;
    effectiveDate: string;
    amounts?: Record<string, bigint> | undefined;
    metadata?: Record<string, unknown> | undefined;
  },
): Promise<TransactionOutput> {
  const h = await requireHold(ctx, input.holdId, true);
  const book = resolveBook(ctx, h.book);
  const metadata = input.metadata ?? {};
  const id = uuidv7();
  const claim = await claimReference(ctx, {
    book: book.id,
    reference: input.reference,
    kind: 'commitHold',
    targetId: id,
    hash: contentHash('commitHold', {
      holdId: h.id,
      effectiveDate: input.effectiveDate,
      amounts: input.amounts ?? null,
      metadata,
    }),
  });
  if (claim.kind === 'replay') return loadTransaction(ctx, claim.targetId);
  assertPending(h);
  if (h.expiresAt && h.expiresAt.getTime() <= Date.now())
    throw new LedgerHoldExpired({ holdId: h.id });

  const committed = commitAmounts(h, input.amounts);
  const posted: ProposedEntry[] = [];
  const releases: {
    lineIndex: number;
    entry: ProposedEntry;
    direction: 'in' | 'out';
    amount: bigint;
  }[] = [];
  h.entries.forEach((e, i) => {
    const amount = committed[i] ?? 0n;
    if (amount === 0n) return;
    const entry: ProposedEntry = {
      account: e.account,
      asset: e.asset,
      amount,
      dimensions: e.dimensions,
      metadata: e.metadata,
    };
    posted.push(entry);
    releases.push({
      lineIndex: i,
      entry,
      direction: e.amount > 0n ? 'in' : 'out',
      amount: -amount,
    });
  });
  if (!posted.length) {
    throw new ValidationFailed({
      issues: [
        { path: ['amounts'], message: 'commit at least one non-zero amount', code: 'custom' },
      ],
    });
  }
  const pendingDelta = releases.map((r) => ({
    ...r.entry,
    amount: r.amount,
    direction: r.direction,
  }));

  await runGuards(ctx, {
    kind: 'commitHold',
    book: book.id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    posted,
    pending: pendingDelta,
    metadata,
    holdId: h.id,
  });
  await enforceBounds(ctx, book.id, posted, pendingDelta);
  await insertTransaction(ctx, book, {
    id,
    reference: input.reference,
    effectiveDate: input.effectiveDate,
    metadata,
    reversalOfId: null,
    holdId: h.id,
    entries: posted,
  });
  await insertPending(
    ctx,
    { id: h.id, book: book.id, effectiveDate: input.effectiveDate },
    'release',
    releases,
  );
  const complete = h.entries.every((e, i) => e.remaining - (committed[i] ?? 0n) === 0n);
  if (complete) {
    await ctx.tx.update(hold).set({ status: 'committed' }).where(eq(hold.id, h.id));
  }
  await ctx.tx.insert(holdHistory).values({
    id: uuidv7(),
    holdId: h.id,
    organizationId: ctx.organizationId,
    kind: 'commit',
    transactionId: id,
    actor: ctx.actor,
  });
  await ctx.emit(holdCommitted, { holdId: h.id, transactionId: id, book: book.id, complete });
  await ctx.audit({
    action: 'ledger.hold.committed',
    entity: { type: 'ledger.hold', id: h.id },
    data: { transactionId: id, complete },
  });
  return loadTransaction(ctx, id);
}

export async function releaseHold(
  ctx: ServiceContext,
  h: HoldOutput,
  kind: 'voidHold' | 'expireHold',
  reference: string,
  date?: string,
): Promise<void> {
  const releases: PendingRow[] = h.entries.map((e, lineIndex) => ({
    lineIndex,
    entry: {
      account: e.account,
      asset: e.asset,
      amount: -e.remaining,
      dimensions: e.dimensions,
      metadata: e.metadata,
    },
    direction: e.amount > 0n ? 'in' : 'out',
    amount: -e.remaining,
  }));
  const effectiveDate = date ?? (await today(ctx));
  await runGuards(ctx, {
    kind,
    book: h.book,
    reference,
    effectiveDate,
    posted: [],
    pending: releases.filter((r) => r.amount !== 0n).map((r) => r.entry),
    metadata: {},
    holdId: h.id,
  });
  await insertPending(ctx, { id: h.id, book: h.book, effectiveDate }, 'release', releases);
  const expired = kind === 'expireHold';
  await ctx.tx
    .update(hold)
    .set({ status: expired ? 'expired' : 'voided' })
    .where(eq(hold.id, h.id));
  await ctx.tx.insert(holdHistory).values({
    id: uuidv7(),
    holdId: h.id,
    organizationId: ctx.organizationId,
    kind: expired ? 'expire' : 'void',
    actor: ctx.actor,
  });
  await ctx.emit(holdVoided, { holdId: h.id, book: h.book, expired });
  await ctx.audit({
    action: expired ? 'ledger.hold.expired' : 'ledger.hold.voided',
    entity: { type: 'ledger.hold', id: h.id },
  });
}

export async function voidHold(
  ctx: ServiceContext,
  input: { holdId: string; reference: string; effectiveDate?: string | undefined },
): Promise<HoldOutput> {
  const h = await requireHold(ctx, input.holdId, true);
  const claim = await claimReference(ctx, {
    book: h.book,
    reference: input.reference,
    kind: 'voidHold',
    targetId: h.id,
    hash: contentHash('voidHold', {
      holdId: h.id,
      ...(input.effectiveDate ? { effectiveDate: input.effectiveDate } : {}),
    }),
  });
  if (claim.kind === 'replay') return requireHold(ctx, claim.targetId);
  assertPending(h);
  await releaseHold(ctx, h, 'voidHold', input.reference, input.effectiveDate);
  return requireHold(ctx, h.id);
}

export async function expireHolds(ctx: ServiceContext, limit = 500): Promise<number> {
  const due = await ctx.tx
    .select({ id: hold.id })
    .from(hold)
    .where(
      and(
        eq(hold.organizationId, ctx.organizationId),
        eq(hold.status, 'pending'),
        lte(hold.expiresAt, sql`now()`),
      ),
    )
    .limit(limit);
  let n = 0;
  for (const { id } of due) {
    try {
      await ctx.tx.transaction(async (savepoint) => {
        const sub: ServiceContext = { ...ctx, tx: savepoint };
        const h = await requireHold(sub, id, true);
        if (h.status !== 'pending') return;
        await releaseHold(sub, h, 'expireHold', `expire:${h.id}`);
        n++;
      });
    } catch (err) {
      ctx.log.warn('Hold expiry was refused; it stays pending', {
        holdId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return n;
}
