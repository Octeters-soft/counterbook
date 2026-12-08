// SPDX-License-Identifier: MIT
import { defineListener, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ExtensionPointRef, ServiceContext } from '@counterbook/core';
import { allocate } from '@counterbook/core/money';
import {
  LedgerAlreadyReversed,
  LedgerBoundsExceeded,
  LedgerReferenceReused,
  ledgerRef,
} from '@counterbook/ledger';
import type { TransactionOutput } from '@counterbook/ledger';
import { partyRef } from '@counterbook/party';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { postable, resolveAccount } from './accounts.js';
import type { AccountRow } from './accounts.js';
import { txCache } from './cache.js';
import type { PostedEntryRow } from './cache.js';
import { functionalAsset, requireSettings } from './calendar.js';
import {
  accountAddress,
  AccountingAlreadyPosted,
  AccountingOverAllocation,
  AccountingPartyBlocked,
  AccountingPartyNotAllowed,
  AccountingPartyRequired,
  AccountingPartyRoleMissing,
  AccountingPostingRuleConflict,
  AccountingPostingRuleMissing,
  AccountingUnbalanced,
  JournalDraftInput,
  parseAddress,
  PostingResult,
  postingRulesPoint,
} from './model.js';
import type { JournalDraft, PostingRule, RuleHelpers } from './model.js';
import { postedEntry, postedEntryLedgerLink } from './schema.js';

export interface EntryMeta {
  readonly reference: string;
  readonly kind: string;
  readonly documentType?: string | undefined;
  readonly documentId?: string | undefined;
  readonly number?: string | null | undefined;
}

export interface ResolvedLine {
  readonly account: AccountRow;
  readonly amount: bigint;
  readonly partyId: string | null;
  readonly address: string;
  readonly dimensions: Record<string, string>;
  readonly memo?: string | undefined;
}

export async function resolveDraft(
  ctx: ServiceContext,
  draft: JournalDraft,
  options: { allowInactive?: boolean } = {},
): Promise<ResolvedLine[]> {
  const lines: ResolvedLine[] = [];
  for (const line of draft.lines) {
    const dimensions = { ...draft.dimensions, ...line.dimensions };
    const account = await resolveAccount(ctx, line.account, {
      dimensions,
      partyId: line.party?.id,
    });
    postable(account, options);
    if (account.partyRole && !line.party)
      throw new AccountingPartyRequired({ accountId: account.id });
    if (!account.partyRole && line.party) {
      throw new AccountingPartyNotAllowed({ accountId: account.id });
    }
    lines.push({
      account,
      amount: line.amount,
      partyId: line.party?.id ?? null,
      address: accountAddress(account.id, line.party),
      dimensions,
      memo: line.memo,
    });
  }
  await checkParties(ctx, lines);
  let debit = 0n;
  let credit = 0n;
  for (const l of lines) {
    if (l.amount > 0n) debit += l.amount;
    else credit -= l.amount;
  }
  if (debit !== credit || lines.some((l) => l.amount === 0n)) {
    throw new AccountingUnbalanced({ debit: debit.toString(), credit: credit.toString() });
  }
  return lines;
}

async function checkParties(ctx: ServiceContext, lines: readonly ResolvedLine[]): Promise<void> {
  const ids = [...new Set(lines.flatMap((l) => (l.partyId ? [l.partyId] : [])))];
  if (!ids.length) return;
  const parties = new Map(
    (await ctx.plugin(partyRef).getMany({ partyIds: ids })).map((p) => [p.id, p]),
  );
  for (const l of lines) {
    if (!l.partyId) continue;
    const p = parties.get(l.partyId);
    if (!p) throw new NotFound({ entity: 'party.party', id: l.partyId });
    if (p.status === 'blocked') throw new AccountingPartyBlocked({ partyId: p.id });
    const role = l.account.partyRole ?? '';
    if (!p.roles.some((r) => r.role === role && r.active)) {
      throw new AccountingPartyRoleMissing({ partyId: p.id, role });
    }
  }
}

async function recordEntry(
  ctx: ServiceContext,
  values: Omit<
    typeof postedEntry.$inferInsert,
    'id' | 'organizationId' | 'actor' | 'dbTransactionId'
  >,
): Promise<PostedEntryRow> {
  const [inserted] = await ctx.tx
    .insert(postedEntry)
    .values({ id: uuidv7(), organizationId: ctx.organizationId, actor: ctx.actor, ...values })
    .onConflictDoNothing()
    .returning();
  if (inserted) {
    txCache(ctx).entries.set(inserted.reference, inserted);
    return inserted;
  }
  const [existing] = await ctx.tx
    .select()
    .from(postedEntry)
    .where(
      and(
        eq(postedEntry.organizationId, ctx.organizationId),
        eq(postedEntry.reference, values.reference),
      ),
    );
  if (!existing) throw new AccountingAlreadyPosted({ reference: values.reference });
  return existing;
}

function transactionMetadata(entry: PostedEntryRow): Record<string, string> {
  const m: Record<string, string> = {
    postedEntryId: entry.id,
    kind: entry.kind,
    action: entry.action,
  };
  if (entry.documentType) m.documentType = entry.documentType;
  if (entry.documentId) m.documentId = entry.documentId;
  if (entry.number) m.number = entry.number;
  if (entry.sourceType) m.sourceType = entry.sourceType;
  if (entry.sourceId) m.sourceId = entry.sourceId;
  return m;
}

async function linkTransaction(
  ctx: ServiceContext,
  entry: PostedEntryRow,
  transactionId: string,
): Promise<void> {
  await ctx.tx
    .insert(postedEntryLedgerLink)
    .values({ transactionId, organizationId: ctx.organizationId, postedEntryId: entry.id })
    .onConflictDoNothing();
}

async function guardLedger<T>(reference: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (LedgerReferenceReused.is(err) || LedgerAlreadyReversed.is(err)) {
      throw new AccountingAlreadyPosted({ reference }, { cause: err });
    }
    if (LedgerBoundsExceeded.is(err) && parseAddress(err.params.account)?.side) {
      throw new AccountingOverAllocation({ account: err.params.account }, { cause: err });
    }
    throw err;
  }
}

function result(entry: PostedEntryRow, t: TransactionOutput): PostingResult {
  return {
    postedEntryId: entry.id,
    reference: entry.reference,
    transactionId: t.id,
    postingDate: t.effectiveDate,
    entries: t.entries.map((e) => {
      const [, accountId = '', , partyId] = e.account.split(':');
      return {
        account: e.account,
        accountId,
        partyId: partyId ?? null,
        amount: e.amount,
        dimensions: e.dimensions,
      };
    }),
  };
}

export async function postDraft(
  ctx: ServiceContext,
  draft: JournalDraft,
  meta: EntryMeta,
): Promise<PostingResult> {
  const s = await requireSettings(ctx);
  const asset = functionalAsset(s);
  // A closing entry replays balances already posted, so like a reversal it may touch accounts
  // that were deactivated since.
  const lines = await resolveDraft(ctx, draft, { allowInactive: meta.kind === 'closing' });
  const entry = await recordEntry(ctx, {
    reference: meta.reference,
    kind: meta.kind,
    action: 'post',
    documentType: meta.documentType ?? null,
    documentId: meta.documentId ?? null,
    number: meta.number ?? null,
    postingDate: draft.postingDate,
    description: draft.description ?? null,
    sourceType: draft.source.type,
    sourceId: draft.source.id,
  });
  const t = await guardLedger(meta.reference, () =>
    ctx.plugin(ledgerRef).post({
      book: 'gl',
      reference: meta.reference,
      effectiveDate: draft.postingDate,
      metadata: transactionMetadata(entry),
      entries: lines.map((l, i) => ({
        account: l.address,
        asset,
        amount: l.amount,
        dimensions: l.dimensions,
        metadata: l.memo ? { line: i + 1, memo: l.memo } : { line: i + 1 },
      })),
    }),
  );
  await linkTransaction(ctx, entry, t.id);
  return result(entry, t);
}

export async function reverseEntry(
  ctx: ServiceContext,
  input: { originalReference: string; date: string; meta: EntryMeta; description?: string | null },
): Promise<PostingResult> {
  const original = await ctx
    .plugin(ledgerRef)
    .getTransactionByReference({ book: 'gl', reference: input.originalReference });
  if (!original) {
    throw new NotFound({ entity: 'ledger.transaction', id: input.originalReference });
  }
  const entry = await recordEntry(ctx, {
    reference: input.meta.reference,
    kind: input.meta.kind,
    action: 'reverse',
    documentType: input.meta.documentType ?? null,
    documentId: input.meta.documentId ?? null,
    number: input.meta.number ?? null,
    postingDate: input.date,
    description: input.description ?? null,
    sourceType: null,
    sourceId: null,
  });
  const t = await guardLedger(input.meta.reference, () =>
    ctx.plugin(ledgerRef).reverse({
      transactionId: original.id,
      reference: input.meta.reference,
      effectiveDate: input.date,
      metadata: transactionMetadata(entry),
    }),
  );
  await linkTransaction(ctx, entry, t.id);
  return result(entry, t);
}

export function ruleKey(source: PostingRule<never>['source']): string {
  return typeof source === 'string' ? `source:${source}` : `event:${source.type}`;
}

export function postingRuleConflicts(
  rules: readonly PostingRule<never>[],
): { source: string; rules: string[] }[] {
  const groups = new Map<string, PostingRule<never>[]>();
  for (const r of rules) {
    const key = ruleKey(r.source);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: { source: string; rules: string[] }[] = [];
  for (const [source, list] of groups) {
    const replaced = new Set(list.flatMap((r) => (r.replaces ? [r.replaces] : [])));
    const live = list.filter((r) => !replaced.has(r.id));
    if (live.length > 1) out.push({ source, rules: live.map((r) => r.id) });
  }
  return out;
}

export function assertPostingRules(core: {
  extensions<T>(point: ExtensionPointRef<T>): T[];
}): void {
  const [conflict] = postingRuleConflicts(core.extensions(postingRulesPoint));
  if (conflict) throw new AccountingPostingRuleConflict(conflict);
}

function findRule(ctx: ServiceContext, key: string): PostingRule<never> | undefined {
  const list = ctx.extensions(postingRulesPoint).filter((r) => ruleKey(r.source) === key);
  if (!list.length) return undefined;
  const replaced = new Set(list.flatMap((r) => (r.replaces ? [r.replaces] : [])));
  const live = list.filter((r) => !replaced.has(r.id));
  if (live.length !== 1) {
    throw new AccountingPostingRuleConflict({ source: key, rules: list.map((r) => r.id) });
  }
  return live[0];
}

function helpers(ctx: ServiceContext, asset: string): RuleHelpers {
  return {
    allocate: (amount, ratios) => allocate(amount, ratios),
    functionalAsset: asset,
    async resolveAccount(ref, dimensions) {
      const row = await resolveAccount(ctx, ref, dimensions ? { dimensions } : {});
      return {
        id: row.id,
        code: row.code,
        type: row.type,
        subtype: row.subtype,
        partyRole: row.partyRole,
      };
    },
    async getOpenItem(item) {
      const b = await ctx.plugin(ledgerRef).getBalance({
        book: 'gl',
        asset,
        account: accountAddress(item.accountId, {
          id: item.partyId,
          openItem: { side: item.side, documentId: item.documentId },
        }),
        ...(item.asOf ? { asOf: item.asOf } : {}),
      });
      return b.posted;
    },
  };
}

async function runRule(
  ctx: ServiceContext,
  rule: PostingRule<never>,
  payload: unknown,
  key: string,
): Promise<PostingResult> {
  const s = await requireSettings(ctx);
  const built = await (rule as PostingRule).build(ctx, payload, helpers(ctx, functionalAsset(s)));
  const draft = JournalDraftInput.parse(built);
  return postDraft(ctx, draft, { reference: `accounting:rule:${rule.id}:${key}`, kind: 'rule' });
}

export const postingRulesListener = defineListener({
  id: 'accounting.posting-rules',
  event: '*',
  mode: 'sync',
  async handler(event, ctx) {
    const rule = findRule(ctx, `event:${event.type}`);
    if (!rule) return;
    const r = rule as PostingRule;
    if (r.when && !r.when(event.payload)) return;
    const key = r.reference?.(event.payload, { eventId: event.id }) ?? event.id;
    await runRule(ctx, rule, event.payload, key);
  },
});

export const postingServices = {
  postFromSource: defineService({
    input: z.object({
      source: z.string().min(1).max(128),
      sourceId: z.string().min(1).max(128),
      payload: z.unknown(),
    }),
    output: PostingResult.nullable(),
    permission: 'accounting.journal.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const rule = findRule(ctx, `source:${input.source}`);
      if (!rule) throw new AccountingPostingRuleMissing({ source: input.source });
      const r = rule as PostingRule;
      if (r.when && !r.when(input.payload)) return null;
      const key = r.reference?.(input.payload, { sourceId: input.sourceId }) ?? input.sourceId;
      return runRule(ctx, rule, input.payload, key);
    },
  }),

  postJournal: defineService({
    input: JournalDraftInput.extend({ reference: z.string().min(1).max(200) }),
    output: PostingResult,
    permission: 'accounting.journal.write',
    kind: 'mutation',
    handler: (input, ctx) =>
      postDraft(ctx, input, { reference: `accounting:api:${input.reference}`, kind: 'api' }),
  }),
};
