// SPDX-License-Identifier: MIT
import { canonicalJson, Conflict, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { resolveAccount } from './accounts.js';
import { findPeriod, fiscalYearOf, functionalAsset, requireSettings } from './calendar.js';
import {
  AccountRefInput,
  AccountingOpeningPartyDefaultAccount,
  AccountingPeriodNotFound,
  accountAddress,
  Amount,
  Dimensions,
  IsoDate,
  openingBalancesImported,
  PeriodClosed,
} from './model.js';
import type { AccountRef, JournalDraftLine } from './model.js';
import { postDraft } from './posting.js';
import { openingBalanceImport } from './schema.js';
import { invoice } from './schema.js';
import { loadParty } from './trade.js';

const Stored = z.object({
  batchRef: z.string(),
  goLiveDate: z.string(),
  reference: z.string(),
  postedEntryId: z.string(),
  documentIds: z.array(z.string()),
  plug: z.string(),
  residual: z.string(),
});

const Output = z.object({
  batchRef: z.string(),
  goLiveDate: z.string(),
  reference: z.string(),
  postedEntryId: z.string(),
  documentIds: z.array(z.string()),
  plug: z.bigint(),
  residual: z.bigint(),
});

function outputOf(row: z.output<typeof Stored>): z.output<typeof Output> {
  return {
    batchRef: row.batchRef,
    goLiveDate: row.goLiveDate,
    reference: row.reference,
    postedEntryId: row.postedEntryId,
    documentIds: row.documentIds,
    plug: BigInt(row.plug),
    residual: BigInt(row.residual),
  };
}

async function openPeriod(ctx: ServiceContext, date: string): Promise<string> {
  const period = await findPeriod(ctx, date);
  if (!period) throw new AccountingPeriodNotFound({ date });
  if (period.status !== 'open') {
    throw new PeriodClosed({ date, periodId: period.id, state: period.status });
  }
  return (await fiscalYearOf(ctx, period.fiscalYearId)).code;
}

async function replay(
  ctx: ServiceContext,
  kind: 'gl' | 'party',
  batchRef: string,
  hash: string,
): Promise<z.output<typeof Output> | undefined> {
  const [row] = await ctx.tx
    .select()
    .from(openingBalanceImport)
    .where(
      and(
        eq(openingBalanceImport.organizationId, ctx.organizationId),
        eq(openingBalanceImport.kind, kind),
        eq(openingBalanceImport.importReference, batchRef),
      ),
    );
  if (!row) return undefined;
  if (row.contentHash !== hash) {
    throw new Conflict({ reason: 'opening batch ref exists with other content' });
  }
  return outputOf(Stored.parse(row.result));
}

async function residualOf(ctx: ServiceContext, accountId: string): Promise<bigint> {
  const s = await requireSettings(ctx);
  const balance = await ctx.plugin(ledgerRef).getBalance({
    book: 'gl',
    account: accountAddress(accountId),
    asset: functionalAsset(s),
  });
  return -balance.posted;
}

async function finish(
  ctx: ServiceContext,
  input: {
    kind: 'gl' | 'party';
    batchRef: string;
    goLiveDate: string;
    hash: string;
    lines: JournalDraftLine[];
    documentIds: string[];
    equityId: string;
  },
): Promise<z.output<typeof Output>> {
  const reference = `accounting:opening:${input.kind}:${input.batchRef}`;
  const posted = await postDraft(
    ctx,
    {
      postingDate: input.goLiveDate,
      description: `Opening balances ${input.batchRef}`,
      source: { type: 'accounting.openingBatch', id: input.batchRef },
      lines: input.lines,
    },
    {
      reference,
      kind: 'opening',
      documentType: 'accounting.openingBatch',
      ...(input.documentIds[0] ? { documentId: input.documentIds[0] } : {}),
    },
  );
  const plug = posted.entries
    .filter((e) => e.accountId === input.equityId)
    .reduce((sum, e) => sum + e.amount, 0n);
  const residual = await residualOf(ctx, input.equityId);
  const stored = {
    batchRef: input.batchRef,
    goLiveDate: input.goLiveDate,
    reference,
    postedEntryId: posted.postedEntryId,
    documentIds: input.documentIds,
    plug: plug.toString(),
    residual: residual.toString(),
  };
  await ctx.tx.insert(openingBalanceImport).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    importReference: input.batchRef,
    kind: input.kind,
    goLiveDate: input.goLiveDate,
    contentHash: input.hash,
    reference,
    postedEntryId: posted.postedEntryId,
    result: stored,
  });
  await ctx.emit(openingBalancesImported, {
    batchRef: input.batchRef,
    kind: input.kind,
    goLiveDate: input.goLiveDate,
  });
  return outputOf(stored);
}

// The ledger takes at most 1000 entries per transaction. A GL batch may add one opening-equity
// plug line, and each party item posts two lines (the item and its equity leg).
const LEDGER_MAX_ENTRIES = 1000;
const MAX_GL_LINES = LEDGER_MAX_ENTRIES - 1;
const MAX_PARTY_ITEMS = LEDGER_MAX_ENTRIES / 2;

const GlLine = z.object({
  account: AccountRefInput,
  amount: Amount.refine((v) => v !== 0n, 'Must not be zero'),
  dimensions: Dimensions.optional(),
});

const PartyItem = z.object({
  partyId: z.uuid(),
  role: z.string().min(1).max(64),
  account: AccountRefInput.optional(),
  documentRef: z.string().min(1).max(64).optional(),
  documentDate: IsoDate.optional(),
  dueDate: IsoDate.optional(),
  amount: Amount.refine((v) => v > 0n, 'Must be positive'),
  side: z.enum(['dr', 'cr']),
  dimensions: Dimensions.optional(),
});

export const openingServices = {
  importGlOpeningBalances: defineService({
    input: z.object({
      batchRef: z.string().min(1).max(128),
      goLiveDate: IsoDate,
      lines: z.array(GlLine).min(1).max(MAX_GL_LINES),
    }),
    output: Output,
    permission: 'accounting.opening.import',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = createHash('sha256').update(canonicalJson(input)).digest('hex');
      const existing = await replay(ctx, 'gl', input.batchRef, hash);
      if (existing) return existing;
      await openPeriod(ctx, input.goLiveDate);
      const lines: JournalDraftLine[] = [];
      let sum = 0n;
      for (const line of input.lines) {
        const account = await resolveAccount(ctx, line.account, {
          ...(line.dimensions ? { dimensions: line.dimensions } : {}),
        });
        if (account.partyRole)
          throw new AccountingOpeningPartyDefaultAccount({ accountId: account.id });
        sum += line.amount;
        lines.push({
          account: { id: account.id },
          amount: line.amount,
          ...(line.dimensions ? { dimensions: line.dimensions } : {}),
        });
      }
      const equity = await resolveAccount(ctx, { mapping: 'openingBalanceEquity' }, {});
      if (sum !== 0n) lines.push({ account: { id: equity.id }, amount: -sum });
      return finish(ctx, {
        kind: 'gl',
        batchRef: input.batchRef,
        goLiveDate: input.goLiveDate,
        hash,
        lines,
        documentIds: [],
        equityId: equity.id,
      });
    },
  }),

  importPartyOpeningBalances: defineService({
    input: z.object({
      batchRef: z.string().min(1).max(128),
      goLiveDate: IsoDate,
      items: z.array(PartyItem).min(1).max(MAX_PARTY_ITEMS),
    }),
    output: Output,
    permission: 'accounting.opening.import',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = createHash('sha256').update(canonicalJson(input)).digest('hex');
      const existing = await replay(ctx, 'party', input.batchRef, hash);
      if (existing) return existing;
      const fy = await openPeriod(ctx, input.goLiveDate);
      const s = await requireSettings(ctx);
      const equity = await resolveAccount(ctx, { mapping: 'openingBalanceEquity' }, {});
      const lines: JournalDraftLine[] = [];
      const documentIds: string[] = [];
      for (const item of input.items) {
        await loadParty(ctx, item.partyId, item.role);
        const ref: AccountRef = item.account ?? {
          mapping: item.side === 'dr' ? 'ar.default' : 'ap.default',
        };
        const account = await resolveAccount(ctx, ref, {
          partyId: item.partyId,
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
        });
        if (account.partyRole !== item.role) {
          throw new AccountingOpeningPartyDefaultAccount({ accountId: account.id });
        }
        const sign = item.side === 'dr' ? 1n : -1n;
        let documentId: string | undefined;
        if (item.documentRef) {
          documentId = uuidv7();
          const { customFields } = ctx.extensionFields.parse('accounting.invoice', {});
          const number = await ctx.numbering.next('accounting.openingItem', {
            date: input.goLiveDate,
            tokens: { FY: fy },
          });
          await ctx.tx.insert(invoice).values({
            id: documentId,
            organizationId: ctx.organizationId,
            kind: 'openingItem',
            balanceSide: item.side,
            partyId: item.partyId,
            partyRole: item.role,
            controlAccountId: account.id,
            documentDate: item.documentDate ?? input.goLiveDate,
            dueDate: item.dueDate ?? input.goLiveDate,
            postingDate: input.goLiveDate,
            externalReference: item.documentRef,
            currency: s.functionalCurrency,
            description: `Opening item ${item.documentRef}`,
            dimensions: item.dimensions ?? {},
            contentHash: hash,
            createdBy: ctx.actor,
            number,
            status: 'posted',
            customFields,
          });
          documentIds.push(documentId);
        }
        lines.push({
          account: { id: account.id },
          amount: sign * item.amount,
          party: {
            id: item.partyId,
            ...(documentId ? { openItem: { side: item.side, documentId } } : {}),
          },
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
        });
        lines.push({ account: { id: equity.id }, amount: -sign * item.amount });
      }
      return finish(ctx, {
        kind: 'party',
        batchRef: input.batchRef,
        goLiveDate: input.goLiveDate,
        hash,
        lines,
        documentIds,
        equityId: equity.id,
      });
    },
  }),
};
