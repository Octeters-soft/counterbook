// SPDX-License-Identifier: MIT
import { Conflict, dateInput, NotFound, uuidv7 } from '@counterbook/core';
import { defineService } from '@counterbook/core';
import { bigintAmount } from '@counterbook/core/money';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  like,
  lte,
  lt,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { readBalances, readDimensionBalances, rollupLag } from './balances.js';
import {
  chainContent,
  commitHold,
  createHold,
  loadHold,
  loadTransactions,
  post,
  resolveBook,
  reverse,
  voidHold,
} from './engine.js';
import {
  Address,
  Asset,
  BalanceOutput,
  Book,
  BoundsInput,
  Dimensions,
  EffectiveDate,
  EntryInput,
  HoldOutput,
  LedgerMetadataInvalid,
  Metadata,
  Reference,
  TransactionOutput,
} from './model.js';
import { dimensionRollupReady, rollup } from './rollup.js';
import {
  ledgerAccount,
  hold,
  ledgerTransaction,
  transactionMetadataHistory,
  monitor,
  posting,
} from './schema.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@counterbook/core';

const PostInput = z.object({
  book: Book,
  reference: Reference,
  effectiveDate: EffectiveDate,
  entries: z.array(EntryInput).min(2).max(1000),
  metadata: Metadata.optional(),
});

const Page = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  before: z.string().optional(),
});

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export const services = {
  post: defineService({
    input: PostInput,
    output: TransactionOutput,
    permission: 'ledger.post',
    kind: 'mutation',
    handler: (input, ctx) => post(ctx, input),
  }),

  reverse: defineService({
    input: z.object({
      transactionId: z.uuid(),
      reference: Reference,
      effectiveDate: EffectiveDate.optional(),
      metadata: Metadata.optional(),
    }),
    output: TransactionOutput,
    permission: 'ledger.post',
    kind: 'mutation',
    handler: (input, ctx) => reverse(ctx, input),
  }),

  hold: defineService({
    input: PostInput.extend({ expiresAt: dateInput().optional() }),
    output: HoldOutput,
    permission: 'ledger.hold',
    kind: 'mutation',
    handler: (input, ctx) => createHold(ctx, input),
  }),

  commitHold: defineService({
    input: z.object({
      holdId: z.uuid(),
      reference: Reference,
      effectiveDate: EffectiveDate,
      amounts: z.record(Asset, bigintAmount()).optional(),
      metadata: Metadata.optional(),
    }),
    output: TransactionOutput,
    permission: 'ledger.hold',
    kind: 'mutation',
    handler: (input, ctx) => commitHold(ctx, input),
  }),

  voidHold: defineService({
    input: z.object({
      holdId: z.uuid(),
      reference: Reference,
      effectiveDate: EffectiveDate.optional(),
    }),
    output: HoldOutput,
    permission: 'ledger.hold',
    kind: 'mutation',
    handler: (input, ctx) => voidHold(ctx, input),
  }),

  correctMetadata: defineService({
    input: z.object({ id: z.uuid().optional(), transactionId: z.uuid(), metadata: Metadata }),
    output: TransactionOutput,
    permission: 'ledger.post',
    kind: 'mutation',
    async handler(input, ctx) {
      const [existing] = await loadTransactions(ctx.tx, ctx.organizationId, [input.transactionId]);
      if (!existing) throw new NotFound({ entity: 'ledger.transaction', id: input.transactionId });
      const schema = resolveBook(ctx, existing.book).metadata?.transaction;
      if (schema) {
        const parsed = schema.safeParse(input.metadata);
        if (!parsed.success) {
          throw new LedgerMetadataInvalid({
            target: 'metadata',
            issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
          });
        }
      }
      if (input.id) {
        // A retry with the same revision id and content changes nothing.
        const [done] = await ctx.tx
          .select()
          .from(transactionMetadataHistory)
          .where(eq(transactionMetadataHistory.id, input.id));
        if (done) {
          const same =
            done.organizationId === ctx.organizationId &&
            done.transactionId === input.transactionId &&
            canonicalJson(done.metadata) === canonicalJson(input.metadata);
          if (!same) throw new Conflict({ reason: 'metadata revision id' });
          return existing;
        }
      }
      await ctx.tx.insert(transactionMetadataHistory).values({
        id: input.id ?? uuidv7(),
        organizationId: ctx.organizationId,
        transactionId: input.transactionId,
        metadata: input.metadata,
        actor: ctx.actor,
      });
      await ctx.audit({
        action: 'ledger.transaction.metadataCorrected',
        entity: { type: 'ledger.transaction', id: input.transactionId },
        data: { before: existing.metadata, after: input.metadata },
      });
      const [t] = await loadTransactions(ctx.tx, ctx.organizationId, [input.transactionId]);
      if (!t) throw new NotFound({ entity: 'ledger.transaction', id: input.transactionId });
      return t;
    },
  }),

  setAccount: defineService({
    input: z.object({
      book: Book,
      address: Address,
      bounds: BoundsInput.optional(),
      metadata: Metadata.optional(),
    }),
    output: z.object({
      book: z.string(),
      address: z.string(),
      bounds: z.object({ min: z.bigint().nullable(), max: z.bigint().nullable() }).nullable(),
      metadata: Metadata,
    }),
    permission: 'ledger.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const book = resolveBook(ctx, input.book);
      if (input.metadata && book.metadata?.account) {
        const parsed = book.metadata.account.safeParse(input.metadata);
        if (!parsed.success) {
          throw new LedgerMetadataInvalid({
            target: 'metadata',
            issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
          });
        }
      }
      const bounds =
        input.bounds === undefined
          ? undefined
          : input.bounds === null
            ? null
            : {
                ...(input.bounds.min === undefined ? {} : { min: input.bounds.min.toString() }),
                ...(input.bounds.max === undefined ? {} : { max: input.bounds.max.toString() }),
              };
      const set = {
        ...(bounds === undefined ? {} : { balanceLimits: bounds }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      };
      const [row] = await ctx.tx
        .insert(ledgerAccount)
        .values({
          organizationId: ctx.organizationId,
          book: book.id,
          accountPath: input.address,
          balanceLimits: bounds ?? null,
          metadata: input.metadata ?? {},
        })
        .onConflictDoUpdate({
          target: [ledgerAccount.organizationId, ledgerAccount.book, ledgerAccount.accountPath],
          set: Object.keys(set).length ? set : { accountPath: input.address },
        })
        .returning();
      await ctx.audit({
        action: 'ledger.account.set',
        entity: { type: 'ledger.account', id: `${book.id}:${input.address}` },
        data: { bounds: bounds ?? null },
      });
      const b = row?.balanceLimits as { min?: string; max?: string } | null | undefined;
      return {
        book: book.id,
        address: input.address,
        bounds: b
          ? {
              min: b.min === undefined ? null : BigInt(b.min),
              max: b.max === undefined ? null : BigInt(b.max),
            }
          : null,
        metadata: (row?.metadata ?? {}) as Record<string, unknown>,
      };
    },
  }),

  setMonitor: defineService({
    input: z.object({
      id: z.uuid().optional(),
      book: Book,
      accountPrefix: z.string().min(1).max(255),
      asset: Asset,
      part: z.enum(['posted', 'available']).default('posted'),
      operator: z.enum(['gte', 'lte']),
      threshold: bigintAmount(),
      description: z.string().max(500).optional(),
    }),
    output: z.object({ id: z.string() }),
    permission: 'ledger.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      resolveBook(ctx, input.book);
      const id = input.id ?? uuidv7();
      const values = {
        book: input.book,
        accountPrefix: input.accountPrefix,
        asset: input.asset,
        balancePart: input.part,
        operator: input.operator,
        threshold: input.threshold.toString(),
        description: input.description ?? null,
        active: true,
      };
      const updated = input.id
        ? await ctx.tx
            .update(monitor)
            .set(values)
            .where(and(eq(monitor.id, id), eq(monitor.organizationId, ctx.organizationId)))
            .returning({ id: monitor.id })
        : [];
      if (input.id && !updated.length) throw new NotFound({ entity: 'ledger.monitor', id });
      if (!input.id) {
        await ctx.tx.insert(monitor).values({ id, organizationId: ctx.organizationId, ...values });
      }
      await ctx.audit({ action: 'ledger.monitor.set', entity: { type: 'ledger.monitor', id } });
      return { id };
    },
  }),

  removeMonitor: defineService({
    input: z.object({ id: z.uuid() }),
    output: z.object({ removed: z.boolean() }),
    permission: 'ledger.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .update(monitor)
        .set({ active: false })
        .where(and(eq(monitor.id, input.id), eq(monitor.organizationId, ctx.organizationId)))
        .returning({ id: monitor.id });
      if (rows.length) {
        await ctx.audit({
          action: 'ledger.monitor.removed',
          entity: { type: 'ledger.monitor', id: input.id },
        });
      }
      return { removed: rows.length > 0 };
    },
  }),

  rollup: defineService({
    input: z.object({ batchSize: z.number().int().min(1).max(100_000).optional() }),
    output: z.object({
      postings: z.number(),
      holdLines: z.number(),
      expiredHolds: z.number(),
      thresholdsCrossed: z.number(),
      busy: z.boolean(),
    }),
    permission: 'ledger.configure',
    kind: 'mutation',
    handler: (input, ctx) => rollup(ctx, input.batchSize),
  }),

  getTransaction: defineService({
    input: z.object({ id: z.uuid() }),
    output: TransactionOutput.nullable(),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const [t] = await loadTransactions(ctx.tx, ctx.organizationId, [input.id]);
      return t ?? null;
    },
  }),

  getTransactionByReference: defineService({
    input: z.object({ book: Book, reference: Reference }),
    output: TransactionOutput.nullable(),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const [row] = await ctx.tx
        .select({ id: ledgerTransaction.id })
        .from(ledgerTransaction)
        .where(
          and(
            eq(ledgerTransaction.organizationId, ctx.organizationId),
            eq(ledgerTransaction.book, input.book),
            eq(ledgerTransaction.reference, input.reference),
          ),
        );
      if (!row) return null;
      const [t] = await loadTransactions(ctx.tx, ctx.organizationId, [row.id]);
      return t ?? null;
    },
  }),

  listTransactions: defineService({
    input: Page.extend({
      book: Book,
      account: Address.optional(),
      referencePrefix: z.string().optional(),
      from: EffectiveDate.optional(),
      to: EffectiveDate.optional(),
    }),
    output: z.object({ items: z.array(TransactionOutput), next: z.string().nullable() }),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = ledgerTransaction;
      const where: SQL[] = [eq(t.organizationId, ctx.organizationId), eq(t.book, input.book)];
      if (input.before) where.push(lt(t.id, input.before));
      if (input.from) where.push(gte(t.effectiveDate, input.from));
      if (input.to) where.push(lte(t.effectiveDate, input.to));
      if (input.referencePrefix) {
        where.push(like(t.reference, `${escapeLike(input.referencePrefix)}%`));
      }
      if (input.account) {
        where.push(
          exists(
            ctx.tx
              .select({ seq: posting.sequenceNo })
              .from(posting)
              .where(and(eq(posting.transactionId, t.id), eq(posting.account, input.account))),
          ),
        );
      }
      const rows = await ctx.tx
        .select({ id: t.id })
        .from(t)
        .where(and(...where))
        .orderBy(desc(t.id))
        .limit(input.limit + 1);
      const ids = rows.slice(0, input.limit).map((r) => r.id);
      const items = await loadTransactions(ctx.tx, ctx.organizationId, ids);
      return { items, next: rows.length > input.limit ? (ids.at(-1) ?? null) : null };
    },
  }),

  listPostings: defineService({
    input: z.object({
      book: Book,
      account: Address.optional(),
      accountPrefix: z.string().min(1).max(255).optional(),
      asset: Asset.optional(),
      from: EffectiveDate.optional(),
      to: EffectiveDate.optional(),
      dimensions: Dimensions.optional(),
      limit: z.number().int().min(1).max(1000).default(200),
      after: z.string().regex(/^\d+$/).optional(),
    }),
    output: z.object({
      items: z.array(
        z.object({
          seq: z.string(),
          transactionId: z.string(),
          account: z.string(),
          asset: z.string(),
          amount: z.bigint(),
          effectiveDate: z.string(),
          dimensions: z.record(z.string(), z.string()),
          metadata: Metadata,
        }),
      ),
      next: z.string().nullable(),
    }),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const p = posting;
      const where: SQL[] = [eq(p.organizationId, ctx.organizationId), eq(p.book, input.book)];
      if (input.account) where.push(eq(p.account, input.account));
      if (input.accountPrefix) {
        where.push(like(p.account, `${escapeLike(input.accountPrefix)}%`));
      }
      if (input.asset) where.push(eq(p.asset, input.asset));
      if (input.from) where.push(gte(p.effectiveDate, input.from));
      if (input.to) where.push(lte(p.effectiveDate, input.to));
      if (input.after) where.push(gt(p.sequenceNo, BigInt(input.after)));
      if (input.dimensions) {
        where.push(sql`${p.dimensions} @> ${JSON.stringify(input.dimensions)}::jsonb`);
      }
      const rows = await ctx.tx
        .select()
        .from(p)
        .where(and(...where))
        .orderBy(asc(p.sequenceNo))
        .limit(input.limit + 1);
      const items = rows.slice(0, input.limit).map((r) => ({
        seq: r.sequenceNo.toString(),
        transactionId: r.transactionId,
        account: r.account,
        asset: r.asset,
        amount: r.amount,
        effectiveDate: r.effectiveDate,
        dimensions: r.dimensions as Record<string, string>,
        metadata: r.metadata as Record<string, unknown>,
      }));
      return {
        items,
        next: rows.length > input.limit ? (items.at(-1)?.seq ?? null) : null,
      };
    },
  }),

  getBalance: defineService({
    input: z.object({
      book: Book,
      account: Address,
      asset: Asset,
      asOf: EffectiveDate.optional(),
      dimensions: Dimensions.optional(),
    }),
    output: BalanceOutput,
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const book = resolveBook(ctx, input.book);
      const base = {
        organizationId: ctx.organizationId,
        book: book.id,
        pairs: [{ account: input.account, asset: input.asset }],
        ...(input.asOf ? { asOf: input.asOf } : {}),
      };
      const [b] =
        input.dimensions && Object.keys(input.dimensions).length
          ? await readDimensionBalances(ctx.tx, {
              ...base,
              dimensions: input.dimensions,
              useRollup: await dimensionRollupReady(
                ctx,
                book.id,
                Object.keys(input.dimensions)[0] ?? '',
              ),
            })
          : await readBalances(ctx.tx, base);
      return (
        b ?? {
          book: book.id,
          account: input.account,
          asset: input.asset,
          posted: 0n,
          pendingIn: 0n,
          pendingOut: 0n,
          available: 0n,
        }
      );
    },
  }),

  balances: defineService({
    input: z.object({
      book: Book,
      accountPrefix: z.string().max(255).optional(),
      asset: Asset.optional(),
      asOf: EffectiveDate.optional(),
      dimensions: Dimensions.optional(),
      groupDepth: z.number().int().min(1).max(128).optional(),
      nonZero: z.boolean().optional(),
    }),
    output: z.array(BalanceOutput),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const book = resolveBook(ctx, input.book);
      const base = {
        organizationId: ctx.organizationId,
        book: book.id,
        ...(input.accountPrefix ? { accountPrefix: input.accountPrefix } : {}),
        ...(input.asset ? { asset: input.asset } : {}),
        ...(input.asOf ? { asOf: input.asOf } : {}),
        ...(input.groupDepth ? { groupDepth: input.groupDepth } : {}),
        ...(input.nonZero ? { nonZero: true } : {}),
      };
      if (input.dimensions && Object.keys(input.dimensions).length) {
        return readDimensionBalances(ctx.tx, {
          ...base,
          dimensions: input.dimensions,
          useRollup: await dimensionRollupReady(
            ctx,
            book.id,
            Object.keys(input.dimensions)[0] ?? '',
          ),
        });
      }
      return readBalances(ctx.tx, base);
    },
  }),

  getHold: defineService({
    input: z.object({ id: z.uuid() }),
    output: HoldOutput.nullable(),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      return (await loadHold(ctx.tx, ctx.organizationId, input.id)) ?? null;
    },
  }),

  listHolds: defineService({
    input: Page.extend({
      book: Book,
      status: z.enum(['pending', 'committed', 'voided', 'expired']).optional(),
      referencePrefix: z.string().optional(),
    }),
    output: z.object({ items: z.array(HoldOutput), next: z.string().nullable() }),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const where: SQL[] = [eq(hold.organizationId, ctx.organizationId), eq(hold.book, input.book)];
      if (input.status) where.push(eq(hold.status, input.status));
      if (input.before) where.push(lt(hold.id, input.before));
      if (input.referencePrefix) {
        where.push(like(hold.reference, `${escapeLike(input.referencePrefix)}%`));
      }
      const rows = await ctx.tx
        .select({ id: hold.id })
        .from(hold)
        .where(and(...where))
        .orderBy(desc(hold.id))
        .limit(input.limit + 1);
      const ids = rows.slice(0, input.limit).map((r) => r.id);
      const items: z.output<typeof HoldOutput>[] = [];
      for (const id of ids) {
        const h = await loadHold(ctx.tx, ctx.organizationId, id);
        if (h) items.push(h);
      }
      return { items, next: rows.length > input.limit ? (ids.at(-1) ?? null) : null };
    },
  }),

  lag: defineService({
    input: z.object({}),
    output: z.object({ postings: z.number(), holdLines: z.number() }),
    permission: 'ledger.read',
    kind: 'query',
    handler: (_input, ctx) => rollupLag(ctx.tx, ctx.organizationId),
  }),

  verifyChain: defineService({
    input: z.object({ book: Book }),
    output: z.object({
      ok: z.boolean(),
      checked: z.number(),
      firstMismatch: z.string().nullable(),
    }),
    permission: 'ledger.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = ledgerTransaction;
      const rows = await ctx.tx
        .select({ id: t.id, hash: t.chainHash })
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            eq(t.book, input.book),
            isNotNull(t.chainPosition),
          ),
        )
        .orderBy(asc(t.chainPosition));
      let prev = '';
      let checked = 0;
      for (let i = 0; i < rows.length; i += 200) {
        const slice = rows.slice(i, i + 200);
        const txs = await loadTransactionsRaw(
          ctx,
          slice.map((r) => r.id),
        );
        for (const r of slice) {
          const t = txs.get(r.id);
          if (!t) return { ok: false, checked, firstMismatch: r.id };
          const expected = createHash('sha256')
            .update(`${prev}${canonicalJson(chainContent(t))}`)
            .digest('hex');
          if (expected !== r.hash) return { ok: false, checked, firstMismatch: r.id };
          prev = expected;
          checked++;
        }
      }
      return { ok: true, checked, firstMismatch: null };
    },
  }),
};

async function loadTransactionsRaw(
  ctx: Parameters<(typeof services)['getTransaction']['handler']>[1],
  ids: readonly string[],
) {
  const list = await loadTransactions(ctx.tx, ctx.organizationId, ids);
  const original = await ctx.tx
    .select({ id: ledgerTransaction.id, metadata: ledgerTransaction.metadata })
    .from(ledgerTransaction)
    .where(
      and(
        eq(ledgerTransaction.organizationId, ctx.organizationId),
        inArray(ledgerTransaction.id, [...ids]),
      ),
    );
  return new Map(
    list.map((t) => [
      t.id,
      { ...t, metadata: original.find((o) => o.id === t.id)?.metadata ?? t.metadata },
    ]),
  );
}

export type LedgerServices = typeof services;
