// SPDX-License-Identifier: MIT
import { boundedDecimal } from '@counterbook/core/money';
import { defineService, NotFound } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { partyRef } from '@counterbook/party';
import { z } from 'zod';
import {
  AccountingTaxProviderMissing,
  AccountingTaxResultInvalid,
  AccountRefInput,
  taxProvidersPoint,
  withholdingProvidersPoint,
} from './model.js';
import type {
  TaxParty,
  TaxProvider,
  TaxRequest,
  TaxResult,
  WithholdingProvider,
  WithholdingRequest,
  WithholdingResult,
} from './model.js';

/** A tax rate: up to 6 integer and 12 fraction digits. */
const DecimalString = boundedDecimal({ precision: 18, scale: 12, negative: true });

const TaxResultSchema = z.object({
  providerVersion: z.string().min(1).max(64),
  lines: z.array(
    z.object({
      lineId: z.string().min(1),
      taxes: z.array(
        z.object({
          code: z.string().min(1).max(64),
          rate: DecimalString,
          base: z.bigint(),
          amount: z.bigint().min(0n),
          account: AccountRefInput,
          recoverable: z.boolean(),
          inclusive: z.boolean(),
        }),
      ),
    }),
  ),
});

const WithholdingResultSchema = z.object({
  providerVersion: z.string().min(1).max(64),
  lines: z.array(
    z.object({
      code: z.string().min(1).max(64),
      rate: DecimalString,
      base: z.bigint(),
      amount: z.bigint().min(0n),
      account: AccountRefInput,
      lineId: z.string().min(1).optional(),
      documentId: z.uuid().optional(),
    }),
  ),
});

export function taxProvider(ctx: ServiceContext, id: string): TaxProvider {
  const p = ctx.extensions(taxProvidersPoint).find((x) => x.id === id);
  if (!p) throw new AccountingTaxProviderMissing({ kind: 'tax', providerId: id });
  return p;
}

export function withholdingProvider(ctx: ServiceContext, id: string): WithholdingProvider {
  const p = ctx.extensions(withholdingProvidersPoint).find((x) => x.id === id);
  if (!p) throw new AccountingTaxProviderMissing({ kind: 'withholding', providerId: id });
  return p;
}

export function assertProviders(
  ctx: ServiceContext,
  ids: {
    taxProviderId?: string | null | undefined;
    withholdingProviderId?: string | null | undefined;
  },
): void {
  if (ids.taxProviderId) taxProvider(ctx, ids.taxProviderId);
  if (ids.withholdingProviderId) withholdingProvider(ctx, ids.withholdingProviderId);
}

export async function taxParty(ctx: ServiceContext, partyId: string): Promise<TaxParty> {
  const [p] = await ctx.plugin(partyRef).getMany({ partyIds: [partyId] });
  if (!p) throw new NotFound({ entity: 'party.party', id: partyId });
  return {
    id: p.id,
    kind: p.kind,
    roles: p.roles.filter((r) => r.active).map((r) => r.role),
    taxIdentifiers: p.taxIdentifiers.map((i) => ({ type: i.type, value: i.value })),
  };
}

export async function calculateTax(
  ctx: ServiceContext,
  providerId: string,
  req: TaxRequest,
): Promise<TaxResult> {
  const raw = await taxProvider(ctx, providerId).calculate(ctx, req);
  const parsed = TaxResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AccountingTaxResultInvalid({
      providerId,
      reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
  }
  const amounts = new Map(req.lines.map((l) => [l.lineId, l.amount]));
  for (const line of parsed.data.lines) {
    const amount = amounts.get(line.lineId);
    if (amount === undefined) {
      throw new AccountingTaxResultInvalid({ providerId, reason: `unknown line ${line.lineId}` });
    }
    const inclusive = line.taxes.filter((t) => t.inclusive).reduce((s, t) => s + t.amount, 0n);
    if (inclusive > amount) {
      throw new AccountingTaxResultInvalid({
        providerId,
        reason: `inclusive taxes exceed line ${line.lineId}`,
      });
    }
    if (inclusive > 0n && !req.pricesIncludeTax) {
      throw new AccountingTaxResultInvalid({
        providerId,
        reason: `inclusive tax on line ${line.lineId} of a document without tax-inclusive prices`,
      });
    }
  }
  return parsed.data;
}

export async function calculateWithholding(
  ctx: ServiceContext,
  providerId: string,
  req: WithholdingRequest,
): Promise<WithholdingResult> {
  const raw = await withholdingProvider(ctx, providerId).calculate(ctx, req);
  const parsed = WithholdingResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AccountingTaxResultInvalid({
      providerId,
      reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
  }
  const lineIds = new Set((req.lines ?? []).map((l) => l.lineId));
  const documents = new Set((req.allocations ?? []).map((a) => a.documentId));
  for (const line of parsed.data.lines) {
    if (line.lineId !== undefined && !lineIds.has(line.lineId)) {
      throw new AccountingTaxResultInvalid({ providerId, reason: `unknown line ${line.lineId}` });
    }
    if (line.documentId !== undefined && !documents.has(line.documentId)) {
      throw new AccountingTaxResultInvalid({
        providerId,
        reason: `unknown document ${line.documentId}`,
      });
    }
  }
  return parsed.data;
}

export const taxServices = {
  listTaxProviders: defineService({
    input: z.object({}),
    output: z.object({
      tax: z.array(z.object({ id: z.string(), description: z.string().nullable() })),
      withholding: z.array(z.object({ id: z.string(), description: z.string().nullable() })),
    }),
    permission: 'accounting.read',
    kind: 'query',
    handler: (_input, ctx) =>
      Promise.resolve({
        tax: ctx
          .extensions(taxProvidersPoint)
          .map((p) => ({ id: p.id, description: p.description ?? null })),
        withholding: ctx
          .extensions(withholdingProvidersPoint)
          .map((p) => ({ id: p.id, description: p.description ?? null })),
      }),
  }),
};
