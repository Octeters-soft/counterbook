// SPDX-License-Identifier: MIT
import { Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { partyRef } from '@counterbook/party';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { resolveAccount } from './accounts.js';
import { requireSettings } from './calendar.js';
import { addDays } from './dates.js';
import {
  AccountRefInput,
  AccountingGuaranteeInvalid,
  AccountingPartyBlocked,
  Amount,
  BUILT_IN_GUARANTEE_TYPES,
  Dimensions,
  guaranteeExpired,
  guaranteeExpiring,
  guaranteeRenewed,
  guaranteeTypesPoint,
  IsoDate,
} from './model.js';
import type { AccountRef } from './model.js';
import { postDraft } from './posting.js';
import {
  guarantee,
  guaranteeAlert,
  guaranteeHistory,
  GUARANTEE_DIRECTIONS,
  GUARANTEE_STATUSES,
} from './schema.js';
import { loadParty } from './trade.js';

type GuaranteeRow = typeof guarantee.$inferSelect;

const Output = z.object({
  id: z.string(),
  direction: z.enum(GUARANTEE_DIRECTIONS),
  type: z.string(),
  status: z.enum(GUARANTEE_STATUSES),
  referenceNo: z.string(),
  amount: z.bigint(),
  marginAmount: z.bigint(),
  issueDate: z.string(),
  expiryDate: z.string(),
  counterpartyPartyId: z.string(),
  issuingBankPartyId: z.string(),
});

function output(row: GuaranteeRow): z.output<typeof Output> {
  return {
    id: row.id,
    direction: row.direction,
    type: row.type,
    status: row.status,
    referenceNo: row.referenceNo,
    amount: row.amount,
    marginAmount: row.marginAmount,
    issueDate: row.issueDate,
    expiryDate: row.expiryDate,
    counterpartyPartyId: row.counterpartyPartyId,
    issuingBankPartyId: row.issuingBankPartyId,
  };
}

function knownType(ctx: ServiceContext, id: string, direction: 'given' | 'received'): boolean {
  if ((BUILT_IN_GUARANTEE_TYPES as readonly string[]).includes(id)) return true;
  const extra = ctx.extensions(guaranteeTypesPoint).find((t) => t.id === id);
  if (!extra) return false;
  return !extra.directions || extra.directions.includes(direction);
}

async function byId(ctx: ServiceContext, id: string): Promise<GuaranteeRow> {
  const [row] = await ctx.tx
    .select()
    .from(guarantee)
    .where(and(eq(guarantee.organizationId, ctx.organizationId), eq(guarantee.id, id)))
    .for('update');
  if (!row) throw new NotFound({ entity: 'accounting.guarantee', id });
  return row;
}

async function partyOpen(ctx: ServiceContext, id: string): Promise<void> {
  const [p] = await ctx.plugin(partyRef).getMany({ partyIds: [id] });
  if (!p) throw new NotFound({ entity: 'party.party', id });
  if (p.status === 'blocked') throw new AccountingPartyBlocked({ partyId: id });
}

async function event(
  ctx: ServiceContext,
  row: GuaranteeRow,
  kind: 'issue' | 'amend' | 'renew' | 'release' | 'invoke' | 'cancel',
  date: string,
  extra?: { amount?: bigint; expiryDate?: string; note?: string },
) {
  await ctx.tx.insert(guaranteeHistory).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    guaranteeId: row.id,
    kind,
    eventDate: date,
    amount: extra?.amount ?? null,
    expiryDate: extra?.expiryDate ?? null,
    note: extra?.note ?? null,
  });
}

async function moveMargin(
  ctx: ServiceContext,
  row: GuaranteeRow,
  date: string,
  amount: bigint,
  direction: 'deposit' | 'refund',
) {
  if (!row.marginAccountId || !row.bankAccountId || amount === 0n) return;
  const margin = direction === 'deposit' ? amount : -amount;
  await postDraft(
    ctx,
    {
      postingDate: date,
      description: `Guarantee ${row.referenceNo}`,
      source: { type: 'accounting.guarantee', id: row.id },
      lines: [
        { account: { id: row.marginAccountId }, amount: margin },
        { account: { id: row.bankAccountId }, amount: -margin },
      ],
    },
    {
      reference: `accounting:guarantee:${row.id}:${direction}:${date}:${amount}`,
      kind: 'guarantee',
      documentType: 'accounting.guarantee',
      documentId: row.id,
    },
  );
}

const Line = z.object({
  account: AccountRefInput,
  amount: Amount.refine((v) => v !== 0n, 'Must not be zero'),
});

export const guaranteeServices = {
  createGuarantee: defineService({
    input: z.object({
      id: z.uuid().optional(),
      direction: z.enum(GUARANTEE_DIRECTIONS),
      type: z.string().min(1).max(64),
      issuingBankPartyId: z.uuid(),
      counterpartyPartyId: z.uuid(),
      referenceNo: z.string().min(1).max(64),
      amount: Amount.refine((v) => v > 0n, 'Must be positive'),
      marginAmount: Amount.refine((v) => v >= 0n, 'Must not be negative').default(0n),
      marginAccount: AccountRefInput.optional(),
      bankAccount: AccountRefInput.optional(),
      issueDate: IsoDate,
      expiryDate: IsoDate,
      claimExpiryDate: IsoDate.optional(),
      alertDaysBefore: z.array(z.number().int().positive().max(3650)).max(12).default([]),
      dimensions: Dimensions.optional(),
      source: z
        .object({ type: z.string().min(1).max(128), id: z.string().min(1).max(128) })
        .optional(),
    }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const s = await requireSettings(ctx);
      if (!knownType(ctx, input.type, input.direction)) {
        throw new AccountingGuaranteeInvalid({ guaranteeId: input.id ?? '', reason: 'type' });
      }
      if (input.expiryDate < input.issueDate) {
        throw new AccountingGuaranteeInvalid({ guaranteeId: input.id ?? '', reason: 'expiry' });
      }
      await loadParty(ctx, input.issuingBankPartyId, 'bank');
      await partyOpen(ctx, input.counterpartyPartyId);
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(guarantee)
          .where(and(eq(guarantee.organizationId, ctx.organizationId), eq(guarantee.id, input.id)));
        if (existing) {
          if (existing.referenceNo === input.referenceNo && existing.amount === input.amount) {
            return output(existing);
          }
          throw new Conflict({ reason: 'guarantee id exists with other content' });
        }
      }
      let marginAccountId: string | null = null;
      let bankAccountId: string | null = null;
      if (input.bankAccount) {
        bankAccountId = (await resolveAccount(ctx, input.bankAccount, {})).id;
      }
      if (input.marginAmount > 0n) {
        const marginRef: AccountRef = input.marginAccount ?? { mapping: 'guarantee.margin' };
        if (!bankAccountId) {
          throw new AccountingGuaranteeInvalid({ guaranteeId: input.id ?? '', reason: 'bank' });
        }
        marginAccountId = (await resolveAccount(ctx, marginRef, {})).id;
      }
      const id = input.id ?? uuidv7();
      const [row] = await ctx.tx
        .insert(guarantee)
        .values({
          id,
          organizationId: ctx.organizationId,
          direction: input.direction,
          type: input.type,
          issuingBankPartyId: input.issuingBankPartyId,
          counterpartyPartyId: input.counterpartyPartyId,
          referenceNo: input.referenceNo,
          amount: input.amount,
          currency: s.functionalCurrency,
          marginAmount: input.marginAmount,
          marginAccountId,
          bankAccountId,
          issueDate: input.issueDate,
          expiryDate: input.expiryDate,
          claimExpiryDate: input.claimExpiryDate ?? null,
          alertDaysBefore: [...input.alertDaysBefore],
          dimensions: input.dimensions ?? {},
          sourceType: input.source?.type ?? null,
          sourceId: input.source?.id ?? null,
          status: 'active',
        })
        .returning();
      if (!row) throw new NotFound({ entity: 'accounting.guarantee', id });
      await event(ctx, row, 'issue', input.issueDate, {
        amount: row.amount,
        expiryDate: row.expiryDate,
      });
      await moveMargin(ctx, row, input.issueDate, row.marginAmount, 'deposit');
      return output(row);
    },
  }),

  amendGuarantee: defineService({
    input: z.object({
      guaranteeId: z.uuid(),
      date: IsoDate,
      referenceNo: z.string().min(1).max(64).optional(),
      claimExpiryDate: IsoDate.nullable().optional(),
      alertDaysBefore: z.array(z.number().int().positive().max(3650)).max(12).optional(),
      note: z.string().max(500).optional(),
    }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await byId(ctx, input.guaranteeId);
      if (row.status !== 'active') {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: row.status });
      }
      const [updated] = await ctx.tx
        .update(guarantee)
        .set({
          ...(input.referenceNo !== undefined ? { referenceNo: input.referenceNo } : {}),
          ...(input.claimExpiryDate !== undefined
            ? { claimExpiryDate: input.claimExpiryDate }
            : {}),
          ...(input.alertDaysBefore !== undefined
            ? { alertDaysBefore: [...input.alertDaysBefore] }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(guarantee.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.guarantee', id: row.id });
      await event(ctx, row, 'amend', input.date, input.note ? { note: input.note } : {});
      return output(updated);
    },
  }),

  renewGuarantee: defineService({
    input: z.object({
      guaranteeId: z.uuid(),
      date: IsoDate,
      expiryDate: IsoDate.optional(),
      amount: Amount.refine((v) => v > 0n, 'Must be positive').optional(),
      marginAmount: Amount.refine((v) => v >= 0n, 'Must not be negative').optional(),
    }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await byId(ctx, input.guaranteeId);
      if (row.status !== 'active' && row.status !== 'expired') {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: row.status });
      }
      const expiryDate = input.expiryDate ?? row.expiryDate;
      const amount = input.amount ?? row.amount;
      const margin = input.marginAmount ?? row.marginAmount;
      if (expiryDate < row.issueDate) {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: 'expiry' });
      }
      if (margin !== row.marginAmount) {
        const delta = margin - row.marginAmount;
        await moveMargin(
          ctx,
          row,
          input.date,
          delta > 0n ? delta : -delta,
          delta > 0n ? 'deposit' : 'refund',
        );
      }
      const [updated] = await ctx.tx
        .update(guarantee)
        .set({ expiryDate, amount, marginAmount: margin, status: 'active', updatedAt: new Date() })
        .where(eq(guarantee.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.guarantee', id: row.id });
      await event(ctx, row, 'renew', input.date, {
        amount: row.amount,
        expiryDate: row.expiryDate,
      });
      await ctx.emit(guaranteeRenewed, {
        guaranteeId: row.id,
        expiryDate,
        amount: amount.toString(),
      });
      return output(updated);
    },
  }),

  releaseGuarantee: defineService({
    input: z.object({ guaranteeId: z.uuid(), date: IsoDate }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await byId(ctx, input.guaranteeId);
      if (row.status === 'released') return output(row);
      if (row.status !== 'active' && row.status !== 'expired') {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: row.status });
      }
      await moveMargin(ctx, row, input.date, row.marginAmount, 'refund');
      const [updated] = await ctx.tx
        .update(guarantee)
        .set({ status: 'released', marginAmount: 0n, updatedAt: new Date() })
        .where(eq(guarantee.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.guarantee', id: row.id });
      await event(ctx, row, 'release', input.date);
      return output(updated);
    },
  }),

  invokeGuarantee: defineService({
    input: z.object({
      guaranteeId: z.uuid(),
      date: IsoDate,
      lines: z.array(Line).min(2).max(20).optional(),
    }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await byId(ctx, input.guaranteeId);
      if (row.status !== 'active' && row.status !== 'expired') {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: row.status });
      }
      const lines = input.lines ? input.lines : await defaultInvocation(ctx, row);
      await postDraft(
        ctx,
        {
          postingDate: input.date,
          description: `Invoke guarantee ${row.referenceNo}`,
          source: { type: 'accounting.guarantee', id: row.id },
          lines: lines.map((l) => ({ account: l.account, amount: l.amount })),
        },
        {
          reference: `accounting:guarantee:${row.id}:invoke`,
          kind: 'guarantee',
          documentType: 'accounting.guarantee',
          documentId: row.id,
        },
      );
      const [updated] = await ctx.tx
        .update(guarantee)
        .set({
          status: 'invoked',
          marginAmount: input.lines ? row.marginAmount : 0n,
          updatedAt: new Date(),
        })
        .where(eq(guarantee.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.guarantee', id: row.id });
      await event(ctx, row, 'invoke', input.date, { amount: row.amount });
      return output(updated);
    },
  }),

  cancelGuarantee: defineService({
    input: z.object({ guaranteeId: z.uuid(), date: IsoDate }),
    output: Output,
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await byId(ctx, input.guaranteeId);
      if (row.status === 'cancelled') return output(row);
      if (row.status !== 'active' && row.status !== 'expired') {
        throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: row.status });
      }
      await moveMargin(ctx, row, input.date, row.marginAmount, 'refund');
      const [updated] = await ctx.tx
        .update(guarantee)
        .set({ status: 'cancelled', marginAmount: 0n, updatedAt: new Date() })
        .where(eq(guarantee.id, row.id))
        .returning();
      if (!updated) throw new NotFound({ entity: 'accounting.guarantee', id: row.id });
      await event(ctx, row, 'cancel', input.date);
      return output(updated);
    },
  }),

  scanGuarantees: defineService({
    input: z.object({ asOf: IsoDate }),
    output: z.object({ expiring: z.array(z.string()), expired: z.array(z.string()) }),
    permission: 'accounting.guarantee.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(guarantee)
        .where(
          and(eq(guarantee.organizationId, ctx.organizationId), eq(guarantee.status, 'active')),
        );
      const expiring: string[] = [];
      const expired: string[] = [];
      for (const row of rows) {
        if (input.asOf >= row.expiryDate) {
          await ctx.tx
            .update(guarantee)
            .set({ status: 'expired', updatedAt: new Date() })
            .where(eq(guarantee.id, row.id));
          await ctx.emit(guaranteeExpired, { guaranteeId: row.id, expiryDate: row.expiryDate });
          expired.push(row.id);
          continue;
        }
        for (const threshold of row.alertDaysBefore) {
          if (addDays(row.expiryDate, -threshold) > input.asOf) continue;
          const seen = await ctx.tx
            .select({ id: guaranteeAlert.id })
            .from(guaranteeAlert)
            .where(
              and(eq(guaranteeAlert.guaranteeId, row.id), eq(guaranteeAlert.threshold, threshold)),
            )
            .limit(1);
          if (seen.length) continue;
          await ctx.tx.insert(guaranteeAlert).values({
            id: uuidv7(),
            organizationId: ctx.organizationId,
            guaranteeId: row.id,
            threshold,
            asOf: input.asOf,
          });
          await ctx.emit(guaranteeExpiring, {
            guaranteeId: row.id,
            expiryDate: row.expiryDate,
            threshold: String(threshold),
          });
          expiring.push(row.id);
        }
      }
      return { expiring, expired };
    },
  }),
};

async function defaultInvocation(
  ctx: ServiceContext,
  row: GuaranteeRow,
): Promise<{ account: AccountRef; amount: bigint }[]> {
  const invocation = await resolveAccount(ctx, { mapping: 'guarantee.invocation' }, {});
  if (row.direction === 'received') {
    // The issuing bank pays us the face: Dr bank, Cr the invocation account. Any margin we held
    // comes back to the bank as well.
    if (!row.bankAccountId) {
      throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: 'bank' });
    }
    const received: { account: AccountRef; amount: bigint }[] = [
      { account: { id: row.bankAccountId }, amount: row.amount },
      { account: { id: invocation.id }, amount: -row.amount },
    ];
    if (row.marginAmount > 0n && row.marginAccountId) {
      received.push(
        { account: { id: row.bankAccountId }, amount: row.marginAmount },
        { account: { id: row.marginAccountId }, amount: -row.marginAmount },
      );
    }
    return received;
  }
  const lines: { account: AccountRef; amount: bigint }[] = [
    { account: { id: invocation.id }, amount: row.amount },
  ];
  let credit = row.amount;
  if (row.marginAmount > 0n && row.marginAccountId) {
    lines.push({ account: { id: row.marginAccountId }, amount: -row.marginAmount });
    credit -= row.marginAmount;
  }
  if (credit !== 0n) {
    if (!row.bankAccountId) {
      throw new AccountingGuaranteeInvalid({ guaranteeId: row.id, reason: 'bank' });
    }
    lines.push({ account: { id: row.bankAccountId }, amount: -credit });
  }
  return lines;
}
