// SPDX-License-Identifier: MIT
import { Conflict, defineService, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { ledgerAccount } from '@counterbook/ledger/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { insertAccount, resolveAccount } from './accounts.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { assertDimensions } from './dimensions.js';
import { createJournal, submitJournal } from './documents.js';
import {
  AccountRefInput,
  AccountingPettyCashInvalid,
  AccountingSubtypeNotAllowed,
  accountAddress,
  Amount,
  Dimensions,
  IsoDate,
} from './model.js';
import type { AccountRef } from './model.js';
import { pettyCashFund } from './schema.js';
import { loadParty } from './trade.js';

type FundRow = typeof pettyCashFund.$inferSelect;

const FundOutput = z.object({
  id: z.string(),
  accountId: z.string(),
  custodianPartyId: z.string(),
  bankAccountId: z.string(),
  imprestAmount: z.bigint(),
  dimensions: z.record(z.string(), z.string()),
  status: z.enum(['active', 'closed']),
});

function fundOutput(row: FundRow): z.output<typeof FundOutput> {
  return {
    id: row.id,
    accountId: row.accountId,
    custodianPartyId: row.custodianPartyId,
    bankAccountId: row.bankAccountId,
    imprestAmount: row.imprestAmount,
    dimensions: row.dimensions,
    status: row.status,
  };
}

async function fundById(ctx: ServiceContext, id: string): Promise<FundRow> {
  const [row] = await ctx.tx
    .select()
    .from(pettyCashFund)
    .where(and(eq(pettyCashFund.organizationId, ctx.organizationId), eq(pettyCashFund.id, id)))
    .for('update');
  if (!row) throw new NotFound({ entity: 'accounting.pettyCashFund', id });
  return row;
}

async function fundBalance(ctx: ServiceContext, accountId: string): Promise<bigint> {
  const s = await requireSettings(ctx);
  const address = accountAddress(accountId);
  await ctx.tx
    .select({ address: ledgerAccount.accountPath })
    .from(ledgerAccount)
    .where(
      and(
        eq(ledgerAccount.organizationId, ctx.organizationId),
        eq(ledgerAccount.book, 'gl'),
        eq(ledgerAccount.accountPath, address),
      ),
    )
    .for('update');
  const balance = await ctx.plugin(ledgerRef).getBalance({
    book: 'gl',
    account: address,
    asset: functionalAsset(s),
  });
  return balance.posted;
}

async function cashVoucher(
  ctx: ServiceContext,
  input: {
    date: string;
    description: string;
    dimensions: Record<string, string>;
    lines: {
      account: AccountRef;
      debit?: bigint;
      credit?: bigint;
      dimensions?: Record<string, string>;
    }[];
  },
) {
  const s = await requireSettings(ctx);
  const draft = await createJournal(ctx, {
    kind: 'pettyCash',
    postingDate: input.date,
    currency: s.functionalCurrency,
    description: input.description,
    ...(Object.keys(input.dimensions).length ? { dimensions: input.dimensions } : {}),
    lines: input.lines.map((line) => ({
      account: line.account,
      ...(line.debit !== undefined ? { debit: line.debit } : {}),
      ...(line.credit !== undefined ? { credit: line.credit } : {}),
      ...(line.dimensions ? { dimensions: line.dimensions } : {}),
    })),
  });
  return submitJournal(ctx, draft.documentType, draft.id);
}

export const fundServices = {
  createPettyCashFund: defineService({
    input: z.object({
      id: z.uuid().optional(),
      account: AccountRefInput.optional(),
      code: z.string().trim().min(1).max(32).optional(),
      name: z.string().trim().min(1).max(200).optional(),
      custodianPartyId: z.uuid(),
      bankAccount: AccountRefInput,
      imprestAmount: Amount.refine((v) => v > 0n, 'Must be positive'),
      dimensions: Dimensions.optional(),
      date: IsoDate,
    }),
    output: FundOutput,
    permission: 'accounting.pettyCash.write',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      await loadParty(ctx, input.custodianPartyId, 'employee');
      const dimensions = input.dimensions ?? {};
      let accountId: string;
      if (input.account) {
        const acc = await resolveAccount(ctx, input.account, { dimensions });
        if (acc.subtype !== 'cash') {
          throw new AccountingSubtypeNotAllowed({
            subtype: acc.subtype ?? '',
            reason: 'petty_cash',
          });
        }
        accountId = acc.id;
      } else {
        if (!input.code || !input.name) {
          throw new AccountingPettyCashInvalid({
            fundId: input.id ?? '',
            reason: 'account_required',
          });
        }
        accountId = await insertAccount(ctx, {
          code: input.code,
          name: input.name,
          type: 'asset',
          subtype: 'cash',
          cashFlowCategory: 'cash',
        });
      }
      const bank = await resolveAccount(ctx, input.bankAccount, { dimensions });
      if (bank.subtype !== 'bank' && bank.subtype !== 'cash') {
        throw new AccountingSubtypeNotAllowed({
          subtype: bank.subtype ?? '',
          reason: 'petty_cash_bank',
        });
      }
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(pettyCashFund)
          .where(
            and(
              eq(pettyCashFund.organizationId, ctx.organizationId),
              eq(pettyCashFund.id, input.id),
            ),
          );
        if (existing) {
          if (
            existing.custodianPartyId === input.custodianPartyId &&
            existing.imprestAmount === input.imprestAmount &&
            existing.bankAccountId === bank.id
          ) {
            return fundOutput(existing);
          }
          throw new Conflict({ reason: 'petty cash fund id exists with other content' });
        }
      }
      await assertDimensions(ctx, [{ accountId, dimensions }]);
      const id = input.id ?? uuidv7();
      const [row] = await ctx.tx
        .insert(pettyCashFund)
        .values({
          id,
          organizationId: ctx.organizationId,
          accountId,
          custodianPartyId: input.custodianPartyId,
          bankAccountId: bank.id,
          imprestAmount: input.imprestAmount,
          dimensions,
        })
        .returning();
      if (!row) throw new NotFound({ entity: 'accounting.pettyCashFund', id });
      await ctx.plugin(ledgerRef).setAccount({
        book: 'gl',
        address: accountAddress(accountId),
        bounds: { min: 0n },
      });
      await cashVoucher(ctx, {
        date: input.date,
        description: `Establish petty cash ${id}`,
        dimensions,
        lines: [
          { account: { id: accountId }, debit: input.imprestAmount, dimensions },
          { account: { id: bank.id }, credit: input.imprestAmount, dimensions },
        ],
      });
      return fundOutput(row);
    },
  }),

  postPettyCash: defineService({
    input: z.object({
      fundId: z.uuid(),
      date: IsoDate,
      description: z.string().max(2000).optional(),
      lines: z
        .array(
          z.object({
            account: AccountRefInput,
            amount: Amount.refine((v) => v > 0n, 'Must be positive'),
            dimensions: Dimensions.optional(),
          }),
        )
        .min(1)
        .max(100),
    }),
    output: z.object({ documentId: z.string(), number: z.string().nullable() }),
    permission: 'accounting.pettyCash.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const fund = await fundById(ctx, input.fundId);
      if (fund.status !== 'active') {
        throw new AccountingPettyCashInvalid({ fundId: fund.id, reason: fund.status });
      }
      const posted = await cashVoucher(ctx, {
        date: input.date,
        description: input.description ?? `Petty cash ${fund.id}`,
        dimensions: fund.dimensions,
        lines: [
          ...input.lines.map((line) => ({
            account: line.account,
            debit: line.amount,
            dimensions: { ...fund.dimensions, ...line.dimensions },
          })),
          {
            account: { id: fund.accountId },
            credit: input.lines.reduce((s, l) => s + l.amount, 0n),
            dimensions: fund.dimensions,
          },
        ],
      });
      return { documentId: posted.id, number: posted.number };
    },
  }),

  replenishFund: defineService({
    input: z.object({ fundId: z.uuid(), date: IsoDate }),
    output: z.object({ fundId: z.string(), amount: z.bigint() }),
    permission: 'accounting.pettyCash.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const fund = await fundById(ctx, input.fundId);
      if (fund.status !== 'active') {
        throw new AccountingPettyCashInvalid({ fundId: fund.id, reason: fund.status });
      }
      const held = await fundBalance(ctx, fund.accountId);
      const amount = fund.imprestAmount - held;
      if (amount < 0n) {
        throw new AccountingPettyCashInvalid({ fundId: fund.id, reason: 'above_imprest' });
      }
      if (amount > 0n) {
        await cashVoucher(ctx, {
          date: input.date,
          description: `Replenish petty cash ${fund.id}`,
          dimensions: fund.dimensions,
          lines: [
            { account: { id: fund.accountId }, debit: amount, dimensions: fund.dimensions },
            { account: { id: fund.bankAccountId }, credit: amount, dimensions: fund.dimensions },
          ],
        });
      }
      return { fundId: fund.id, amount };
    },
  }),

  changeImprest: defineService({
    input: z.object({
      fundId: z.uuid(),
      imprestAmount: Amount.refine((v) => v > 0n, 'Must be positive'),
      date: IsoDate,
    }),
    output: FundOutput,
    permission: 'accounting.pettyCash.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const fund = await fundById(ctx, input.fundId);
      if (fund.status !== 'active') {
        throw new AccountingPettyCashInvalid({ fundId: fund.id, reason: fund.status });
      }
      const delta = input.imprestAmount - fund.imprestAmount;
      if (delta !== 0n) {
        await cashVoucher(ctx, {
          date: input.date,
          description: `Change imprest ${fund.id}`,
          dimensions: fund.dimensions,
          lines:
            delta > 0n
              ? [
                  { account: { id: fund.accountId }, debit: delta, dimensions: fund.dimensions },
                  {
                    account: { id: fund.bankAccountId },
                    credit: delta,
                    dimensions: fund.dimensions,
                  },
                ]
              : [
                  {
                    account: { id: fund.bankAccountId },
                    debit: -delta,
                    dimensions: fund.dimensions,
                  },
                  {
                    account: { id: fund.accountId },
                    credit: -delta,
                    dimensions: fund.dimensions,
                  },
                ],
        });
      }
      const [row] = await ctx.tx
        .update(pettyCashFund)
        .set({ imprestAmount: input.imprestAmount, updatedAt: new Date() })
        .where(eq(pettyCashFund.id, fund.id))
        .returning();
      if (!row) throw new NotFound({ entity: 'accounting.pettyCashFund', id: fund.id });
      return fundOutput(row);
    },
  }),

  closeFund: defineService({
    input: z.object({ fundId: z.uuid(), date: IsoDate }),
    output: FundOutput,
    permission: 'accounting.pettyCash.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const fund = await fundById(ctx, input.fundId);
      if (fund.status === 'closed') return fundOutput(fund);
      const held = await fundBalance(ctx, fund.accountId);
      if (held > 0n) {
        await cashVoucher(ctx, {
          date: input.date,
          description: `Close petty cash ${fund.id}`,
          dimensions: fund.dimensions,
          lines: [
            { account: { id: fund.bankAccountId }, debit: held, dimensions: fund.dimensions },
            { account: { id: fund.accountId }, credit: held, dimensions: fund.dimensions },
          ],
        });
      }
      const [row] = await ctx.tx
        .update(pettyCashFund)
        .set({ status: 'closed', updatedAt: new Date() })
        .where(eq(pettyCashFund.id, fund.id))
        .returning();
      if (!row) throw new NotFound({ entity: 'accounting.pettyCashFund', id: fund.id });
      return fundOutput(row);
    },
  }),
};
