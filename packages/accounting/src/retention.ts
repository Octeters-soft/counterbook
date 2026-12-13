// SPDX-License-Identifier: MIT
import { Conflict, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal, allocate, boundedDecimal } from '@counterbook/core/money';
import { ledgerRef } from '@counterbook/ledger';
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { functionalAsset, requireSettings } from './calendar.js';
import { requireWrite, submit } from './lifecycle.js';
import { AccountingRetentionInvalid, accountAddress, Amount, IsoDate } from './model.js';
import {
  advancePaymentSchedule,
  advancePaymentScheduleLine,
  advanceRecoveryLine,
  payment,
  retentionReleaseSchedule,
  invoice,
  invoiceLine,
} from './schema.js';
import {
  findTrade,
  balanceSideOf,
  sign,
  TRADE_SPECS,
  tradeLifecycle,
  tradeTotals,
} from './trade.js';

/** A percentage: up to 6 integer and 12 fraction digits. */
const DecimalString = boundedDecimal({ precision: 18, scale: 12 });

function percentOf(base: bigint, percent: string): bigint {
  const pct = new Decimal(percent);
  if (pct.isZero()) return 0n;
  if (pct.eq(100)) return base;
  return allocate(base, [pct.toString(), new Decimal(100).sub(pct).toString()])[0] ?? 0n;
}

async function openAmount(
  ctx: ServiceContext,
  accountId: string,
  partyId: string,
  side: 'dr' | 'cr',
  documentId: string,
): Promise<bigint> {
  const s = await requireSettings(ctx);
  const balance = await ctx.plugin(ledgerRef).getBalance({
    book: 'gl',
    account: accountAddress(accountId, { id: partyId, openItem: { side, documentId } }),
    asset: functionalAsset(s),
  });
  return sign(side) * balance.posted;
}

export const retentionServices = {
  setRetentionSchedule: defineService({
    input: z.object({
      documentId: z.uuid(),
      lines: z
        .array(
          z
            .object({
              dueDate: IsoDate.optional(),
              milestone: z.string().min(1).max(200).optional(),
              percent: DecimalString.optional(),
              amount: Amount.refine((v) => v > 0n, 'Must be positive').optional(),
            })
            .refine((l) => (l.dueDate !== undefined) !== (l.milestone !== undefined), {
              error: 'Give a due date or a milestone',
            })
            .refine((l) => (l.percent !== undefined) !== (l.amount !== undefined), {
              error: 'Give a percent or an amount',
            }),
        )
        .min(1)
        .max(60),
    }),
    output: z.object({ documentId: z.string(), lines: z.number().int() }),
    permission: 'accounting.document.submit',
    kind: 'mutation',
    async handler(input, ctx) {
      const doc = await findTrade(ctx, input.documentId);
      if (!doc || doc.status !== 'posted' || !doc.retentionAccountId) {
        throw new AccountingRetentionInvalid({
          documentId: input.documentId,
          reason: 'not_retained',
        });
      }
      await requireWrite(ctx, TRADE_SPECS[doc.kind].permission);
      const existing = await ctx.tx
        .select()
        .from(retentionReleaseSchedule)
        .where(eq(retentionReleaseSchedule.documentId, doc.id));
      if (existing.some((l) => l.releasedDocumentId)) {
        throw new AccountingRetentionInvalid({ documentId: doc.id, reason: 'already_released' });
      }
      if (existing.length) {
        await ctx.tx
          .delete(retentionReleaseSchedule)
          .where(eq(retentionReleaseSchedule.documentId, doc.id));
      }
      await ctx.tx.insert(retentionReleaseSchedule).values(
        input.lines.map((line, i) => ({
          id: uuidv7(),
          organizationId: ctx.organizationId,
          documentId: doc.id,
          lineNo: i + 1,
          dueDate: line.dueDate ?? null,
          milestone: line.milestone ?? null,
          percent: line.percent ?? null,
          amount: line.amount ?? null,
        })),
      );
      return { documentId: doc.id, lines: input.lines.length };
    },
  }),

  releaseRetention: defineService({
    input: z.object({
      id: z.uuid().optional(),
      documentId: z.uuid(),
      amount: Amount.refine((v) => v > 0n, 'Must be positive').optional(),
      date: IsoDate,
      scheduleLineId: z.uuid().optional(),
    }),
    output: z.object({
      documentId: z.string(),
      number: z.string().nullable(),
      amount: z.bigint(),
      status: z.string(),
    }),
    permission: 'accounting.document.submit',
    kind: 'mutation',
    async handler(input, ctx) {
      const source = await findTrade(ctx, input.documentId);
      if (!source || source.status !== 'posted' || !source.retentionAccountId) {
        throw new AccountingRetentionInvalid({
          documentId: input.documentId,
          reason: 'not_retained',
        });
      }
      const spec = TRADE_SPECS[source.kind];
      await requireWrite(ctx, spec.permission);
      if (input.id) {
        // A retry with the same id returns the release it made.
        const done = await findTrade(ctx, input.id);
        if (done) {
          const [line] = await ctx.tx
            .select({ amount: invoiceLine.amount })
            .from(invoiceLine)
            .where(eq(invoiceLine.documentId, done.id));
          const same =
            done.kind === 'retentionRelease' &&
            done.originalDocumentId === source.id &&
            done.postingDate === input.date &&
            (input.amount === undefined || line?.amount === input.amount);
          if (!same) throw new Conflict({ reason: 'retention release id' });
          return {
            documentId: done.id,
            number: done.number,
            amount: line?.amount ?? 0n,
            status: done.status,
          };
        }
      }
      const outstanding = await openAmount(
        ctx,
        source.retentionAccountId,
        source.partyId,
        balanceSideOf(source),
        source.id,
      );
      let amount = input.amount;
      const scheduleId = input.scheduleLineId;
      if (scheduleId) {
        const [line] = await ctx.tx
          .select()
          .from(retentionReleaseSchedule)
          .where(
            and(
              eq(retentionReleaseSchedule.documentId, source.id),
              eq(retentionReleaseSchedule.id, scheduleId),
            ),
          )
          .for('update');
        if (!line || line.releasedDocumentId) {
          throw new AccountingRetentionInvalid({ documentId: source.id, reason: 'schedule_line' });
        }
        if (amount === undefined) {
          const totals = await tradeTotals(ctx, source);
          amount = line.amount ?? (line.percent ? percentOf(totals.retention, line.percent) : 0n);
        }
      }
      if (amount === undefined) amount = outstanding;
      if (amount <= 0n || amount > outstanding) {
        throw new AccountingRetentionInvalid({ documentId: source.id, reason: 'amount' });
      }
      const id = input.id ?? uuidv7();
      const hash = createHash('sha256')
        .update(`${source.id}:${amount.toString()}:${input.date}`)
        .digest('hex');
      const { customFields } = ctx.extensionFields.parse('accounting.invoice', {});
      const lineExt = ctx.extensionFields.parse('accounting.invoice_line', {}).customFields;
      await ctx.tx.insert(invoice).values({
        id,
        organizationId: ctx.organizationId,
        kind: 'retentionRelease',
        balanceSide: balanceSideOf(source),
        partyId: source.partyId,
        partyRole: source.partyRole,
        controlAccountId: source.controlAccountId,
        documentDate: input.date,
        dueDate: input.date,
        postingDate: input.date,
        originalDocumentId: source.id,
        currency: source.currency,
        description: `Retention release of ${source.number ?? source.id}`,
        dimensions: source.dimensions,
        contentHash: hash,
        createdBy: ctx.actor,
        customFields,
      });
      await ctx.tx.insert(invoiceLine).values({
        documentId: id,
        lineNo: 1,
        organizationId: ctx.organizationId,
        description: 'Retention release',
        amount,
        accountId: source.retentionAccountId,
        accountRef: { id: source.retentionAccountId },
        dimensions: source.dimensions,
        customFields: lineExt,
      });
      await submit(ctx, await tradeLifecycle(ctx, 'accounting.retentionRelease', id));
      if (scheduleId) {
        await ctx.tx
          .update(retentionReleaseSchedule)
          .set({ releasedDocumentId: id })
          .where(eq(retentionReleaseSchedule.id, scheduleId));
      }
      const row = await findTrade(ctx, id);
      return {
        documentId: id,
        number: row?.number ?? null,
        amount,
        status: row?.status ?? 'posted',
      };
    },
  }),

  setAdvancePaymentSchedule: defineService({
    input: z
      .object({
        paymentId: z.uuid(),
        percentOfDocument: DecimalString.optional(),
        fixedPerDocument: Amount.refine((v) => v > 0n, 'Must be positive').optional(),
        schedule: z
          .array(
            z.object({
              dueDate: IsoDate,
              amount: Amount.refine((v) => v > 0n, 'Must be positive'),
            }),
          )
          .min(1)
          .max(60)
          .optional(),
      })
      .refine(
        (p) =>
          [p.percentOfDocument, p.fixedPerDocument, p.schedule].filter((v) => v !== undefined)
            .length === 1,
        { error: 'Give one of percent, fixed amount or a schedule' },
      ),
    output: z.object({ paymentId: z.string(), mode: z.enum(['percent', 'fixed', 'schedule']) }),
    permission: 'accounting.payment.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const [pay] = await ctx.tx
        .select()
        .from(payment)
        .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, input.paymentId)))
        .for('update');
      if (!pay || pay.status !== 'posted' || pay.purpose !== 'advance') {
        throw new AccountingRetentionInvalid({
          documentId: input.paymentId,
          reason: 'not_an_advance',
        });
      }
      let mode: 'percent' | 'fixed' | 'schedule';
      if (input.schedule) mode = 'schedule';
      else if (input.fixedPerDocument !== undefined) mode = 'fixed';
      else mode = 'percent';
      const [existing] = await ctx.tx
        .select()
        .from(advancePaymentSchedule)
        .where(eq(advancePaymentSchedule.paymentId, pay.id));
      const planId = existing?.id ?? uuidv7();
      if (existing) {
        await ctx.tx
          .delete(advancePaymentScheduleLine)
          .where(eq(advancePaymentScheduleLine.scheduleId, existing.id));
        await ctx.tx
          .update(advancePaymentSchedule)
          .set({
            mode,
            percent: input.percentOfDocument ?? null,
            fixedAmount: input.fixedPerDocument ?? null,
            updatedAt: new Date(),
          })
          .where(eq(advancePaymentSchedule.id, existing.id));
      } else {
        await ctx.tx.insert(advancePaymentSchedule).values({
          id: planId,
          organizationId: ctx.organizationId,
          paymentId: pay.id,
          mode,
          percent: input.percentOfDocument ?? null,
          fixedAmount: input.fixedPerDocument ?? null,
        });
      }
      if (input.schedule) {
        await ctx.tx.insert(advancePaymentScheduleLine).values(
          input.schedule.map((line, i) => ({
            scheduleId: planId,
            lineNo: i + 1,
            organizationId: ctx.organizationId,
            dueDate: line.dueDate,
            amount: line.amount,
          })),
        );
      }
      return { paymentId: pay.id, mode };
    },
  }),

  proposeAdvanceRecoveries: defineService({
    input: z.object({ documentId: z.uuid() }),
    output: z.object({
      documentId: z.string(),
      recoveries: z.array(z.object({ paymentId: z.string(), amount: z.bigint() })),
    }),
    permission: 'accounting.document.submit',
    kind: 'mutation',
    async handler(input, ctx) {
      const doc = await findTrade(ctx, input.documentId);
      if (
        !doc ||
        doc.status !== 'draft' ||
        (doc.kind !== 'salesInvoice' && doc.kind !== 'purchaseBill')
      ) {
        throw new AccountingRetentionInvalid({
          documentId: input.documentId,
          reason: 'not_a_draft',
        });
      }
      await requireWrite(ctx, TRADE_SPECS[doc.kind].permission);
      const totals = await tradeTotals(ctx, doc);
      const base = totals.gross - totals.retention;
      let room = base;
      const expected = doc.kind === 'salesInvoice' ? 'receipt' : 'payment';
      const side = expected === 'receipt' ? 'cr' : 'dr';
      const pays = await ctx.tx
        .select({
          paymentId: payment.id,
          remainderAccountId: payment.remainderAccountId,
          partyId: payment.partyId,
          planId: advancePaymentSchedule.id,
          mode: advancePaymentSchedule.mode,
          percent: advancePaymentSchedule.percent,
          fixedAmount: advancePaymentSchedule.fixedAmount,
        })
        .from(payment)
        .innerJoin(advancePaymentSchedule, eq(advancePaymentSchedule.paymentId, payment.id))
        .where(
          and(
            eq(payment.organizationId, ctx.organizationId),
            eq(payment.partyId, doc.partyId),
            eq(payment.kind, expected),
            eq(payment.purpose, 'advance'),
            eq(payment.status, 'posted'),
          ),
        )
        .orderBy(asc(payment.createdAt));
      const recoveries: { paymentId: string; amount: bigint }[] = [];
      for (const pay of pays) {
        if (room <= 0n) break;
        const remaining = await openAmount(
          ctx,
          pay.remainderAccountId,
          pay.partyId,
          side,
          pay.paymentId,
        );
        if (remaining <= 0n) continue;
        let planned = 0n;
        if (pay.mode === 'percent' && pay.percent) planned = percentOf(base, pay.percent);
        if (pay.mode === 'fixed' && pay.fixedAmount) planned = pay.fixedAmount;
        if (pay.mode === 'schedule') {
          const lines = await ctx.tx
            .select()
            .from(advancePaymentScheduleLine)
            .where(eq(advancePaymentScheduleLine.scheduleId, pay.planId));
          planned = lines
            .filter((l) => l.dueDate <= doc.documentDate)
            .reduce((s, l) => s + l.amount, 0n);
        }
        const amount = [planned, remaining, room].reduce((m, v) => (v < m ? v : m));
        if (amount <= 0n) continue;
        recoveries.push({ paymentId: pay.paymentId, amount });
        room -= amount;
      }
      await ctx.tx.delete(advanceRecoveryLine).where(eq(advanceRecoveryLine.documentId, doc.id));
      if (recoveries.length) {
        await ctx.tx.insert(advanceRecoveryLine).values(
          recoveries.map((r, i) => ({
            documentId: doc.id,
            lineNo: i + 1,
            organizationId: ctx.organizationId,
            paymentId: r.paymentId,
            amount: r.amount,
          })),
        );
      }
      return { documentId: doc.id, recoveries };
    },
  }),
};
