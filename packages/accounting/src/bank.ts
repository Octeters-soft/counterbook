// SPDX-License-Identifier: MIT
import { Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { canonicalJson } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { ledgerTransaction, posting as ledgerPosting } from '@counterbook/ledger/schema';
import { createHash } from 'node:crypto';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { insertAccount, resolveAccount } from './accounts.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { addDays, daysBetween } from './dates.js';
import { cancel, postDocument, reverse } from './lifecycle.js';
import {
  accountAddress,
  AccountRefInput,
  AccountingChequeInvalidTransition,
  AccountingReconciliationMismatch,
  AccountingSubtypeNotAllowed,
  Amount,
  chequeTransitioned,
  IsoDate,
  reconciliationFinalized,
  statementImported,
  statementParsersPoint,
} from './model.js';
import { postDraft } from './posting.js';
import type { PostingResult } from './model.js';
import { lockPayment, paymentLifecycle } from './payments.js';
import {
  bankAccount,
  bankReconciliation,
  bankStatement,
  bankStatementLine,
  cheque,
  chequeHistory,
  CHEQUE_STATUSES,
  postedEntry,
  bankReconciliationMatch,
} from './schema.js';
import { invalid, loadParty } from './trade.js';

type ChequeRow = typeof cheque.$inferSelect;
type BankRow = typeof bankAccount.$inferSelect;

const ISSUED: Record<string, readonly string[]> = {
  pending: ['cancelled'],
  issued: ['presented', 'cleared', 'bounced', 'cancelled'],
  presented: ['cleared', 'bounced', 'cancelled'],
  cleared: ['bounced'],
};
const RECEIVED: Record<string, readonly string[]> = {
  pending: ['cancelled'],
  received: ['deposited', 'cleared', 'bounced', 'returned'],
  deposited: ['cleared', 'bounced', 'returned'],
  cleared: ['bounced', 'returned'],
};

function allowed(row: ChequeRow, to: string): boolean {
  const table = row.direction === 'issued' ? ISSUED : RECEIVED;
  return (table[row.status] ?? []).includes(to);
}

interface LedgerPosting {
  readonly seq: string;
  readonly transactionId: string;
  readonly amount: bigint;
  readonly effectiveDate: string;
}

/** Every posting of a bank account in the range, following the ledger's page cursor. */
async function bankPostings(
  ctx: ServiceContext,
  address: string,
  range: { from?: string; to?: string },
): Promise<LedgerPosting[]> {
  const out: LedgerPosting[] = [];
  let after: string | undefined;
  do {
    const page = await ctx.plugin(ledgerRef).listPostings({
      book: 'gl',
      account: address,
      ...range,
      limit: 1000,
      ...(after ? { after } : {}),
    });
    out.push(...page.items);
    after = page.next ?? undefined;
  } while (after);
  return out;
}

async function bankById(ctx: ServiceContext, id: string): Promise<BankRow> {
  const [row] = await ctx.tx
    .select()
    .from(bankAccount)
    .where(and(eq(bankAccount.organizationId, ctx.organizationId), eq(bankAccount.id, id)));
  if (!row) throw new NotFound({ entity: 'accounting.bankAccount', id });
  return row;
}

async function chequeById(ctx: ServiceContext, id: string): Promise<ChequeRow> {
  const [row] = await ctx.tx
    .select()
    .from(cheque)
    .where(and(eq(cheque.organizationId, ctx.organizationId), eq(cheque.id, id)))
    .for('update');
  if (!row) throw new NotFound({ entity: 'accounting.cheque', id });
  return row;
}

async function note(ctx: ServiceContext, row: ChequeRow, to: string, date: string): Promise<void> {
  await ctx.tx.insert(chequeHistory).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    chequeId: row.id,
    status: to as (typeof CHEQUE_STATUSES)[number],
    eventDate: date,
    reference: null,
    note: null,
  });
  await ctx.emit(chequeTransitioned, {
    chequeId: row.id,
    paymentId: row.paymentId,
    from: row.status,
    to,
    date,
  });
}

async function clearCheque(
  ctx: ServiceContext,
  row: ChequeRow,
  date: string,
): Promise<PostingResult | undefined> {
  if (!row.bankAccountId || !row.paymentId) return undefined;
  const bank = await bankById(ctx, row.bankAccountId);
  if (!bank.chequeClearing) return undefined;
  const pay = await lockPayment(
    ctx,
    `accounting.${row.direction === 'issued' ? 'payment' : 'receipt'}`,
    row.paymentId,
  );
  const bankAmount = row.direction === 'issued' ? -row.amount : row.amount;
  return postDraft(
    ctx,
    {
      postingDate: date,
      description: `Cheque ${row.number}`,
      source: { type: 'accounting.cheque', id: row.id },
      lines: [
        { account: { id: bank.accountId }, amount: bankAmount },
        { account: { id: pay.cashOrBankAccountId }, amount: -bankAmount },
      ],
    },
    {
      reference: `accounting:cheque:${row.id}:clear`,
      kind: 'cheque',
      documentType: 'accounting.cheque',
      documentId: row.id,
    },
  );
}

async function bankLegSeq(
  ctx: ServiceContext,
  transactionId: string,
  accountId: string,
): Promise<bigint | undefined> {
  const [leg] = await ctx.tx
    .select({ seq: ledgerPosting.sequenceNo })
    .from(ledgerPosting)
    .where(
      and(
        eq(ledgerPosting.transactionId, transactionId),
        eq(ledgerPosting.account, accountAddress(accountId)),
      ),
    );
  return leg?.seq;
}

/** A cheque that bounced, was cancelled or was returned can no longer clear. */
function assertCanClear(row: ChequeRow): void {
  if (row.status !== 'cleared' && !allowed(row, 'cleared')) {
    throw new AccountingChequeInvalidTransition({
      chequeId: row.id,
      from: row.status,
      to: 'cleared',
    });
  }
}

async function markCleared(ctx: ServiceContext, row: ChequeRow, date: string): Promise<void> {
  if (row.status === 'cleared' || !allowed(row, 'cleared')) return;
  await ctx.tx
    .update(cheque)
    .set({ status: 'cleared', updatedAt: new Date() })
    .where(eq(cheque.id, row.id));
  await note(ctx, row, 'cleared', date);
}

async function documentOf(
  ctx: ServiceContext,
  transactionId: string,
): Promise<{ documentType?: string; documentId?: string }> {
  const [tx] = await ctx.tx
    .select({ metadata: ledgerTransaction.metadata })
    .from(ledgerTransaction)
    .where(eq(ledgerTransaction.id, transactionId));
  return tx?.metadata ?? {};
}

function within(total: bigint, part: bigint): boolean {
  if (total > 0n) return part > 0n && part <= total;
  if (total < 0n) return part < 0n && part >= total;
  return false;
}

const BankOutput = z.object({
  id: z.string(),
  accountId: z.string(),
  bankPartyId: z.string(),
  accountName: z.string(),
  accountNumber: z.string().nullable(),
  branch: z.string().nullable(),
  routing: z.string().nullable(),
  chequeClearing: z.boolean(),
  status: z.enum(['active', 'inactive']),
});

const ChequeOutput = z.object({
  id: z.string(),
  direction: z.enum(['received', 'issued']),
  status: z.enum(CHEQUE_STATUSES),
  number: z.string(),
  amount: z.bigint(),
  issueDate: z.string(),
  chequeDate: z.string(),
  partyId: z.string(),
  paymentId: z.string().nullable(),
  bankAccountId: z.string().nullable(),
});

function chequeOutput(row: ChequeRow): z.output<typeof ChequeOutput> {
  return {
    id: row.id,
    direction: row.direction,
    status: row.status,
    number: row.number,
    amount: row.amount,
    issueDate: row.issueDate,
    chequeDate: row.chequeDate,
    partyId: row.partyId,
    paymentId: row.paymentId,
    bankAccountId: row.bankAccountId,
  };
}

export const bankServices = {
  createBankAccount: defineService({
    input: z.object({
      id: z.uuid().optional(),
      account: AccountRefInput.optional(),
      code: z.string().trim().min(1).max(32).optional(),
      name: z.string().trim().min(1).max(200).optional(),
      bankPartyId: z.uuid(),
      accountName: z.string().trim().min(1).max(200),
      accountNumber: z.string().max(64).optional(),
      branch: z.string().max(200).optional(),
      routing: z.string().max(64).optional(),
      chequeClearing: z.boolean().default(true),
    }),
    output: BankOutput,
    permission: 'accounting.bank.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      await loadParty(ctx, input.bankPartyId, 'bank');
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(bankAccount)
          .where(
            and(eq(bankAccount.organizationId, ctx.organizationId), eq(bankAccount.id, input.id)),
          );
        if (existing) {
          if (
            existing.bankPartyId === input.bankPartyId &&
            existing.accountName === input.accountName
          ) {
            return {
              id: existing.id,
              accountId: existing.accountId,
              bankPartyId: existing.bankPartyId,
              accountName: existing.accountName,
              accountNumber: existing.accountNumber,
              branch: existing.branch,
              routing: existing.routingNumber,
              chequeClearing: existing.chequeClearing,
              status: existing.status,
            };
          }
          throw new Conflict({ reason: 'bank account id exists with other content' });
        }
      }
      let accountId: string;
      if (input.account) {
        const acc = await resolveAccount(ctx, input.account, {});
        if (acc.subtype !== 'bank') {
          throw new AccountingSubtypeNotAllowed({
            subtype: acc.subtype ?? '',
            reason: 'bank_account',
          });
        }
        accountId = acc.id;
      } else {
        if (!input.code || !input.name) {
          throw new AccountingSubtypeNotAllowed({ subtype: 'bank', reason: 'account_required' });
        }
        accountId = await insertAccount(ctx, {
          code: input.code,
          name: input.name,
          type: 'asset',
          subtype: 'bank',
          cashFlowCategory: 'cash',
        });
      }
      const [taken] = await ctx.tx
        .select({ id: bankAccount.id })
        .from(bankAccount)
        .where(
          and(
            eq(bankAccount.organizationId, ctx.organizationId),
            eq(bankAccount.accountId, accountId),
          ),
        );
      if (taken)
        throw new Conflict({ reason: 'bank account already registered for this ledger account' });
      const id = input.id ?? uuidv7();
      const [row] = await ctx.tx
        .insert(bankAccount)
        .values({
          id,
          organizationId: ctx.organizationId,
          accountId,
          bankPartyId: input.bankPartyId,
          accountName: input.accountName,
          accountNumber: input.accountNumber ?? null,
          branch: input.branch ?? null,
          routingNumber: input.routing ?? null,
          chequeClearing: input.chequeClearing,
        })
        .returning();
      if (!row) throw new NotFound({ entity: 'accounting.bankAccount', id });
      return {
        id: row.id,
        accountId: row.accountId,
        bankPartyId: row.bankPartyId,
        accountName: row.accountName,
        accountNumber: row.accountNumber,
        branch: row.branch,
        routing: row.routingNumber,
        chequeClearing: row.chequeClearing,
        status: row.status,
      };
    },
  }),

  transitionCheque: defineService({
    input: z.object({
      chequeId: z.uuid(),
      to: z.enum(CHEQUE_STATUSES),
      date: IsoDate,
    }),
    output: ChequeOutput,
    permission: 'accounting.cheque.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await chequeById(ctx, input.chequeId);
      if (row.status === input.to) return chequeOutput(row);
      if (!allowed(row, input.to)) {
        throw new AccountingChequeInvalidTransition({
          chequeId: row.id,
          from: row.status,
          to: input.to,
        });
      }
      if (!row.paymentId) throw new NotFound({ entity: 'accounting.payment', id: row.id });
      const kind = row.direction === 'issued' ? 'payment' : 'receipt';
      if (input.to === 'cancelled' && row.status === 'pending') {
        await cancel(
          ctx,
          await paymentLifecycle(ctx, `accounting.${kind}`, row.paymentId),
          undefined,
        );
      } else if (input.to === 'bounced' || input.to === 'returned' || input.to === 'cancelled') {
        await reverse(
          ctx,
          await paymentLifecycle(ctx, `accounting.${kind}`, row.paymentId),
          input.date,
        );
      } else if (input.to === 'cleared') {
        await clearCheque(ctx, row, input.date);
      }
      const [updated] = await ctx.tx
        .update(cheque)
        .set({ status: input.to, updatedAt: new Date() })
        .where(eq(cheque.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.cheque', id: row.id });
      if (updated.status !== row.status) await note(ctx, row, input.to, input.date);
      return chequeOutput(updated);
    },
  }),

  matureCheques: defineService({
    input: z.object({ asOf: IsoDate }),
    output: z.object({ posted: z.array(z.string()) }),
    permission: 'accounting.cheque.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const due = await ctx.tx
        .select()
        .from(cheque)
        .where(
          and(
            eq(cheque.organizationId, ctx.organizationId),
            eq(cheque.status, 'pending'),
            lte(cheque.chequeDate, input.asOf),
          ),
        );
      const posted: string[] = [];
      for (const row of due) {
        if (!row.paymentId) continue;
        const kind = row.direction === 'issued' ? 'payment' : 'receipt';
        const lc = await paymentLifecycle(ctx, `accounting.${kind}`, row.paymentId);
        if (lc.row.status !== 'submitted') continue;
        await postDocument(ctx, lc, lc.row);
        posted.push(row.id);
      }
      return { posted };
    },
  }),

  importBankStatement: defineService({
    input: z.object({
      bankAccountId: z.uuid(),
      statementRef: z.string().min(1).max(200),
      openingBalance: Amount.optional(),
      closingBalance: Amount.optional(),
      lines: z
        .array(
          z.object({
            date: IsoDate,
            amount: Amount,
            description: z.string().min(1).max(500),
            reference: z.string().max(200).optional(),
            counterparty: z.string().max(200).optional(),
            externalId: z.string().max(200).optional(),
          }),
        )
        .min(1)
        .max(5000),
    }),
    output: z.object({
      id: z.string(),
      imported: z.number().int(),
      skipped: z.number().int(),
    }),
    permission: 'accounting.bank.reconcile',
    kind: 'mutation',
    async handler(input, ctx) {
      const bank = await bankById(ctx, input.bankAccountId);
      const [existing] = await ctx.tx
        .select()
        .from(bankStatement)
        .where(
          and(
            eq(bankStatement.organizationId, ctx.organizationId),
            eq(bankStatement.bankAccountId, bank.id),
            eq(bankStatement.statementRef, input.statementRef),
          ),
        );
      const statementId = existing?.id ?? uuidv7();
      if (!existing) {
        await ctx.tx.insert(bankStatement).values({
          id: statementId,
          organizationId: ctx.organizationId,
          bankAccountId: bank.id,
          statementRef: input.statementRef,
          openingBalance: input.openingBalance ?? null,
          closingBalance: input.closingBalance ?? null,
        });
      }
      let imported = 0;
      let skipped = 0;
      let lineNo =
        (
          await ctx.tx
            .select({ n: sql<number>`coalesce(max(${bankStatementLine.lineNo}), 0)` })
            .from(bankStatementLine)
            .where(eq(bankStatementLine.statementId, statementId))
        )[0]?.n ?? 0;
      for (const line of input.lines) {
        const contentHash = createHash('sha256')
          .update(
            canonicalJson({
              date: line.date,
              amount: line.amount.toString(),
              reference: line.reference ?? null,
              description: line.description,
            }),
          )
          .digest('hex');
        const duplicate = await ctx.tx
          .select({ id: bankStatementLine.id })
          .from(bankStatementLine)
          .where(
            and(
              eq(bankStatementLine.bankAccountId, bank.id),
              line.externalId
                ? eq(bankStatementLine.externalId, line.externalId)
                : eq(bankStatementLine.contentHash, contentHash),
            ),
          )
          .limit(1);
        if (duplicate.length) {
          skipped += 1;
          continue;
        }
        lineNo += 1;
        await ctx.tx.insert(bankStatementLine).values({
          id: uuidv7(),
          organizationId: ctx.organizationId,
          statementId,
          bankAccountId: bank.id,
          lineNo,
          lineDate: line.date,
          amount: line.amount,
          description: line.description,
          reference: line.reference ?? null,
          counterparty: line.counterparty ?? null,
          externalId: line.externalId ?? null,
          contentHash,
        });
        imported += 1;
      }
      await ctx.emit(statementImported, {
        statementId,
        bankAccountId: bank.id,
        lineCount: String(imported),
      });
      return { id: statementId, imported, skipped };
    },
  }),

  suggestMatches: defineService({
    input: z.object({
      bankAccountId: z.uuid(),
      windowDays: z.number().int().min(0).max(30).default(5),
    }),
    output: z.object({
      suggestions: z.array(
        z.object({ lineId: z.string(), postingSequenceNo: z.string(), amount: z.bigint() }),
      ),
    }),
    permission: 'accounting.bank.reconcile',
    kind: 'query',
    async handler(input, ctx) {
      const bank = await bankById(ctx, input.bankAccountId);
      const lines = await ctx.tx
        .select()
        .from(bankStatementLine)
        .where(
          and(
            eq(bankStatementLine.organizationId, ctx.organizationId),
            eq(bankStatementLine.bankAccountId, bank.id),
            eq(bankStatementLine.status, 'unmatched'),
          ),
        );
      const dates = lines.map((l) => l.lineDate).sort();
      const first = dates[0];
      const last = dates.at(-1);
      const postings = {
        items:
          first && last
            ? await bankPostings(ctx, accountAddress(bank.accountId), {
                from: addDays(first, -input.windowDays),
                to: addDays(last, input.windowDays),
              })
            : [],
      };
      const cheques = await ctx.tx
        .select()
        .from(cheque)
        .where(
          and(eq(cheque.organizationId, ctx.organizationId), eq(cheque.bankAccountId, bank.id)),
        );
      const dbTransactionIds = [...new Set(postings.items.map((p) => p.transactionId))];
      const docs = new Map<string, { documentId?: string }>();
      if (dbTransactionIds.length) {
        const txs = await ctx.tx
          .select({ id: ledgerTransaction.id, metadata: ledgerTransaction.metadata })
          .from(ledgerTransaction)
          .where(inArray(ledgerTransaction.id, dbTransactionIds));
        for (const tx of txs) {
          docs.set(tx.id, tx.metadata as { documentId?: string });
        }
      }
      const suggestions: { lineId: string; postingSequenceNo: string; amount: bigint }[] = [];
      for (const line of lines) {
        const near = (date: string) =>
          Math.abs(daysBetween(line.lineDate, date)) <= input.windowDays;
        const byAmount = postings.items.find(
          (p) => p.amount === line.amount && near(p.effectiveDate),
        );
        const numbered = line.reference
          ? cheques.find((c) => c.number === line.reference)
          : undefined;
        const byNumber = numbered
          ? postings.items.find((p) => {
              const meta = docs.get(p.transactionId);
              return (
                (meta?.documentId === numbered.id || meta?.documentId === numbered.paymentId) &&
                near(p.effectiveDate)
              );
            })
          : undefined;
        const hit = byAmount ?? byNumber;
        if (hit)
          suggestions.push({ lineId: line.id, postingSequenceNo: hit.seq, amount: line.amount });
      }
      return { suggestions };
    },
  }),

  match: defineService({
    input: z.object({
      statementLineId: z.uuid(),
      postingSequenceNo: z.string().regex(/^\d+$/),
      amount: Amount,
    }),
    output: z.object({
      statementLineId: z.string(),
      status: z.enum(['unmatched', 'matched', 'ignored']),
    }),
    permission: 'accounting.bank.reconcile',
    kind: 'mutation',
    async handler(input, ctx) {
      const [line] = await ctx.tx
        .select()
        .from(bankStatementLine)
        .where(
          and(
            eq(bankStatementLine.organizationId, ctx.organizationId),
            eq(bankStatementLine.id, input.statementLineId),
          ),
        )
        .for('update');
      if (!line)
        throw new NotFound({ entity: 'accounting.bankStatementLine', id: input.statementLineId });
      const result = (status: 'unmatched' | 'matched' | 'ignored') => ({
        statementLineId: line.id,
        status,
      });
      if (line.status === 'matched') return result('matched');
      const lineBank = await bankById(ctx, line.bankAccountId);
      const given = BigInt(input.postingSequenceNo);
      const [posting] = await ctx.tx
        .select()
        .from(ledgerPosting)
        .where(
          and(
            eq(ledgerPosting.organizationId, ctx.organizationId),
            eq(ledgerPosting.sequenceNo, given),
          ),
        );
      if (!posting) throw new NotFound({ entity: 'ledger.posting', id: input.postingSequenceNo });
      const meta = await documentOf(ctx, posting.transactionId);
      let seq = given;
      if (
        (meta.documentType === 'accounting.payment' ||
          meta.documentType === 'accounting.receipt') &&
        meta.documentId
      ) {
        const pay = await lockPayment(ctx, meta.documentType, meta.documentId);
        if (pay.method === 'cheque' && pay.chequeId) {
          const row = await chequeById(ctx, pay.chequeId);
          assertCanClear(row);
          const bank = row.bankAccountId ? await bankById(ctx, row.bankAccountId) : undefined;
          if (bank?.chequeClearing) {
            let transactionId: string | undefined;
            if (row.status !== 'cleared') {
              transactionId = (await clearCheque(ctx, row, line.lineDate))?.transactionId;
              await markCleared(ctx, row, line.lineDate);
            } else {
              transactionId = (
                await ctx.plugin(ledgerRef).getTransactionByReference({
                  book: 'gl',
                  reference: `accounting:cheque:${row.id}:clear`,
                })
              )?.id;
            }
            const bankSeq = transactionId
              ? await bankLegSeq(ctx, transactionId, bank.accountId)
              : undefined;
            if (bankSeq) seq = bankSeq;
          } else if (bank) {
            await markCleared(ctx, row, line.lineDate);
          }
        }
      } else if (meta.documentType === 'accounting.cheque' && meta.documentId) {
        const row = await chequeById(ctx, meta.documentId);
        assertCanClear(row);
        await markCleared(ctx, row, line.lineDate);
      }
      // The matched posting must be a leg on this line's bank account, and all lines matched to it
      // together may not exceed its amount.
      const [target] = await ctx.tx
        .select({ account: ledgerPosting.account, amount: ledgerPosting.amount })
        .from(ledgerPosting)
        .where(
          and(
            eq(ledgerPosting.organizationId, ctx.organizationId),
            eq(ledgerPosting.sequenceNo, seq),
          ),
        );
      if (target?.account !== accountAddress(lineBank.accountId)) {
        throw invalid('postingSequenceNo', "Not a posting of this statement line's bank account");
      }
      const existing = await ctx.tx
        .select()
        .from(bankReconciliationMatch)
        .where(eq(bankReconciliationMatch.statementLineId, line.id));
      if (existing.some((m) => m.postingSequenceNo === seq)) {
        return result(line.status === 'ignored' ? 'ignored' : 'unmatched');
      }
      const matched = existing.reduce((s, m) => s + m.amount, 0n);
      const next = matched + input.amount;
      if (!within(line.amount, next)) {
        throw new AccountingReconciliationMismatch({
          statementBalance: line.amount.toString(),
          computed: next.toString(),
        });
      }
      const seqKey = JSON.stringify(['accounting.reconcile', ctx.organizationId, seq.toString()]);
      await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${seqKey}, 0))`);
      const [used] = await ctx.tx
        .select({ amount: sql<string | null>`sum(${bankReconciliationMatch.amount})` })
        .from(bankReconciliationMatch)
        .where(
          and(
            eq(bankReconciliationMatch.organizationId, ctx.organizationId),
            eq(bankReconciliationMatch.postingSequenceNo, seq),
          ),
        );
      const onPosting = BigInt(used?.amount ?? 0) + input.amount;
      if (!within(target.amount, onPosting)) {
        throw new AccountingReconciliationMismatch({
          statementBalance: target.amount.toString(),
          computed: onPosting.toString(),
        });
      }
      await ctx.tx.insert(bankReconciliationMatch).values({
        id: uuidv7(),
        organizationId: ctx.organizationId,
        statementLineId: line.id,
        postingSequenceNo: seq,
        amount: input.amount,
      });
      const status: 'matched' | 'unmatched' = next === line.amount ? 'matched' : 'unmatched';
      await ctx.tx
        .update(bankStatementLine)
        .set({ status })
        .where(eq(bankStatementLine.id, line.id));
      return result(status);
    },
  }),

  unmatch: defineService({
    input: z.object({ statementLineId: z.uuid(), postingSequenceNo: z.string().regex(/^\d+$/) }),
    output: z.object({ statementLineId: z.string(), status: z.string() }),
    permission: 'accounting.bank.reconcile',
    kind: 'mutation',
    async handler(input, ctx) {
      const seq = BigInt(input.postingSequenceNo);
      const [row] = await ctx.tx
        .select()
        .from(bankReconciliationMatch)
        .where(
          and(
            eq(bankReconciliationMatch.organizationId, ctx.organizationId),
            eq(bankReconciliationMatch.statementLineId, input.statementLineId),
            eq(bankReconciliationMatch.postingSequenceNo, seq),
          ),
        );
      if (!row)
        throw new NotFound({
          entity: 'accounting.bankReconciliationMatch',
          id: input.statementLineId,
        });
      if (row.reconciliationId) {
        throw new AccountingReconciliationMismatch({
          statementBalance: '0',
          computed: 'finalized',
        });
      }
      await ctx.tx.delete(bankReconciliationMatch).where(eq(bankReconciliationMatch.id, row.id));
      await ctx.tx
        .update(bankStatementLine)
        .set({ status: 'unmatched' })
        .where(eq(bankStatementLine.id, input.statementLineId));
      return { statementLineId: input.statementLineId, status: 'unmatched' };
    },
  }),

  createFromStatementLine: defineService({
    input: z.object({
      lineId: z.uuid(),
      account: AccountRefInput,
      dimensions: z.record(z.string(), z.string()).optional(),
    }),
    output: z.object({ postedEntryId: z.string(), postingSequenceNo: z.string() }),
    permission: 'accounting.bank.reconcile',
    kind: 'mutation',
    async handler(input, ctx) {
      const [line] = await ctx.tx
        .select()
        .from(bankStatementLine)
        .where(
          and(
            eq(bankStatementLine.organizationId, ctx.organizationId),
            eq(bankStatementLine.id, input.lineId),
          ),
        );
      if (!line) throw new NotFound({ entity: 'accounting.bankStatementLine', id: input.lineId });
      // One journal per line, keyed by its reference: a retry returns it.
      const reference = `accounting:statement-line:${line.id}`;
      const [prior] = await ctx.tx
        .select({ id: postedEntry.id })
        .from(postedEntry)
        .where(
          and(
            eq(postedEntry.organizationId, ctx.organizationId),
            eq(postedEntry.reference, reference),
          ),
        );
      if (prior) {
        const [match] = await ctx.tx
          .select({ seq: bankReconciliationMatch.postingSequenceNo })
          .from(bankReconciliationMatch)
          .where(eq(bankReconciliationMatch.statementLineId, line.id));
        if (line.status !== 'matched' || !match) {
          throw new Conflict({ reason: 'statement line already posted' });
        }
        return { postedEntryId: prior.id, postingSequenceNo: match.seq.toString() };
      }
      const bank = await bankById(ctx, line.bankAccountId);
      const posted = await postDraft(
        ctx,
        {
          postingDate: line.lineDate,
          description: line.description,
          source: { type: 'accounting.bankStatementLine', id: line.id },
          lines: [
            {
              account: { id: bank.accountId },
              amount: line.amount,
              ...(input.dimensions ? { dimensions: input.dimensions } : {}),
            },
            {
              account: input.account,
              amount: -line.amount,
              ...(input.dimensions ? { dimensions: input.dimensions } : {}),
            },
          ],
        },
        {
          reference,
          kind: 'statement',
          documentType: 'accounting.bankStatementLine',
          documentId: line.id,
        },
      );
      const [leg] = await ctx.tx
        .select({ seq: ledgerPosting.sequenceNo })
        .from(ledgerPosting)
        .where(
          and(
            eq(ledgerPosting.transactionId, posted.transactionId),
            eq(ledgerPosting.account, accountAddress(bank.accountId)),
          ),
        );
      if (!leg) throw new NotFound({ entity: 'ledger.posting', id: posted.transactionId });
      await ctx.tx.insert(bankReconciliationMatch).values({
        id: uuidv7(),
        organizationId: ctx.organizationId,
        statementLineId: line.id,
        postingSequenceNo: leg.seq,
        amount: line.amount,
      });
      await ctx.tx
        .update(bankStatementLine)
        .set({ status: 'matched' })
        .where(eq(bankStatementLine.id, line.id));
      return { postedEntryId: posted.postedEntryId, postingSequenceNo: leg.seq.toString() };
    },
  }),

  finalizeReconciliation: defineService({
    input: z.object({
      bankAccountId: z.uuid(),
      asOf: IsoDate,
      statementBalance: Amount,
    }),
    output: z.object({
      id: z.string(),
      bookBalance: z.bigint(),
      statementBalance: z.bigint(),
    }),
    permission: 'accounting.bank.reconcile',
    kind: 'mutation',
    async handler(input, ctx) {
      const bank = await bankById(ctx, input.bankAccountId);
      const s = await requireSettings(ctx);
      const address = accountAddress(bank.accountId);
      const balance = await ctx.plugin(ledgerRef).getBalance({
        book: 'gl',
        account: address,
        asset: functionalAsset(s),
        asOf: input.asOf,
      });
      const postings = { items: await bankPostings(ctx, address, { to: input.asOf }) };
      // Only matches of this bank account's statement lines dated on or before asOf count: a
      // posting matched to a later line is still outstanding at asOf.
      const matches = await ctx.tx
        .select({
          id: bankReconciliationMatch.id,
          statementLineId: bankReconciliationMatch.statementLineId,
          postingSequenceNo: bankReconciliationMatch.postingSequenceNo,
          amount: bankReconciliationMatch.amount,
          reconciliationId: bankReconciliationMatch.reconciliationId,
        })
        .from(bankReconciliationMatch)
        .innerJoin(
          bankStatementLine,
          eq(bankStatementLine.id, bankReconciliationMatch.statementLineId),
        )
        .where(
          and(
            eq(bankReconciliationMatch.organizationId, ctx.organizationId),
            eq(bankStatementLine.bankAccountId, bank.id),
            lte(bankStatementLine.lineDate, input.asOf),
          ),
        );
      const matchedBySeq = new Map<string, bigint>();
      const matchedByLine = new Map<string, bigint>();
      for (const m of matches) {
        const key = m.postingSequenceNo.toString();
        matchedBySeq.set(key, (matchedBySeq.get(key) ?? 0n) + m.amount);
        matchedByLine.set(
          m.statementLineId,
          (matchedByLine.get(m.statementLineId) ?? 0n) + m.amount,
        );
      }
      const unmatchedBook = postings.items.reduce(
        (sum, p) => sum + p.amount - (matchedBySeq.get(p.seq) ?? 0n),
        0n,
      );
      const unmatchedLines = await ctx.tx
        .select()
        .from(bankStatementLine)
        .where(
          and(
            eq(bankStatementLine.organizationId, ctx.organizationId),
            eq(bankStatementLine.bankAccountId, bank.id),
            eq(bankStatementLine.status, 'unmatched'),
            lte(bankStatementLine.lineDate, input.asOf),
          ),
        );
      const unmatchedStatement = unmatchedLines.reduce(
        (sum, l) => sum + l.amount - (matchedByLine.get(l.id) ?? 0n),
        0n,
      );
      const computed = balance.posted - unmatchedBook + unmatchedStatement;
      if (computed !== input.statementBalance) {
        throw new AccountingReconciliationMismatch({
          statementBalance: input.statementBalance.toString(),
          computed: computed.toString(),
        });
      }
      const id = uuidv7();
      await ctx.tx.insert(bankReconciliation).values({
        id,
        organizationId: ctx.organizationId,
        bankAccountId: bank.id,
        asOf: input.asOf,
        statementBalance: input.statementBalance,
        bookBalance: balance.posted,
        status: 'finalized',
      });
      for (const row of matches) {
        if (row.reconciliationId) continue;
        await ctx.tx
          .update(bankReconciliationMatch)
          .set({ reconciliationId: id })
          .where(eq(bankReconciliationMatch.id, row.id));
      }
      await ctx.emit(reconciliationFinalized, {
        reconciliationId: id,
        bankAccountId: bank.id,
        asOf: input.asOf,
        statementBalance: input.statementBalance.toString(),
      });
      return { id, bookBalance: balance.posted, statementBalance: input.statementBalance };
    },
  }),

  listStatementParsers: defineService({
    input: z.object({}),
    output: z.object({ parsers: z.array(z.object({ id: z.string(), label: z.string() })) }),
    permission: 'accounting.read',
    kind: 'query',
    handler(_input, ctx) {
      return Promise.resolve({
        parsers: ctx.extensions(statementParsersPoint).map((p) => ({ id: p.id, label: p.label })),
      });
    },
  }),
};
