// SPDX-License-Identifier: MIT
import { defineService } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, eq, ilike, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { requireAccount } from './accounts.js';
import { txCache } from './cache.js';
import { requireSettings } from './calendar.js';
import {
  AccountingDimensionForbidden,
  AccountingDimensionKeyTaken,
  AccountingDimensionRequired,
  AccountingDimensionUnknown,
  AccountingDimensionValueInvalid,
  DimensionKey,
  Dimensions,
  dimensionsPoint,
} from './model.js';
import type { DimensionProvider } from './model.js';
import { account, accountDimensionRequirement, dimensionType, dimensionValue } from './schema.js';

export interface DimensionProblem {
  readonly code: 'unknown' | 'invalid' | 'required' | 'forbidden';
  readonly key: string;
  readonly values?: string[];
  readonly accountId?: string;
}

export interface DimensionedItem {
  readonly accountId: string;
  readonly dimensions: Readonly<Record<string, string>>;
}

function codeProviders(ctx: ServiceContext): Map<string, DimensionProvider> {
  return new Map(ctx.extensions(dimensionsPoint).map((p) => [p.key, p]));
}

async function dataKeys(ctx: ServiceContext, refresh = false): Promise<Set<string>> {
  const cache = txCache(ctx);
  if (cache.dataDimensions && !refresh) return cache.dataDimensions;
  const rows = await ctx.tx
    .select({ key: dimensionType.key })
    .from(dimensionType)
    .where(
      and(eq(dimensionType.organizationId, ctx.organizationId), eq(dimensionType.active, true)),
    );
  cache.dataDimensions = new Set(rows.map((r) => r.key));
  return cache.dataDimensions;
}

async function invalidDataValues(
  ctx: ServiceContext,
  key: string,
  values: readonly string[],
): Promise<string[]> {
  const rows = await ctx.tx
    .select({ code: dimensionValue.code })
    .from(dimensionValue)
    .where(
      and(
        eq(dimensionValue.organizationId, ctx.organizationId),
        eq(dimensionValue.typeKey, key),
        eq(dimensionValue.active, true),
        inArray(dimensionValue.code, [...values]),
      ),
    );
  const found = new Set(rows.map((r) => r.code));
  return values.filter((v) => !found.has(v));
}

async function ruleResolver(ctx: ServiceContext, accountIds: readonly string[]) {
  const rules = await ctx.tx
    .select()
    .from(accountDimensionRequirement)
    .where(eq(accountDimensionRequirement.organizationId, ctx.organizationId));
  if (!rules.length) return () => new Map<string, 'required' | 'forbidden'>();
  const parents = new Map<string, string | null>();
  let frontier = [...new Set(accountIds)];
  for (let depth = 0; frontier.length && depth < 12; depth++) {
    const rows = await ctx.tx
      .select({ id: account.id, parentId: account.parentId })
      .from(account)
      .where(and(eq(account.organizationId, ctx.organizationId), inArray(account.id, frontier)));
    for (const r of rows) parents.set(r.id, r.parentId);
    frontier = rows.flatMap((r) => (r.parentId && !parents.has(r.parentId) ? [r.parentId] : []));
  }
  const byAccount = new Map<string, Map<string, 'required' | 'forbidden'>>();
  for (const r of rules) {
    const m = byAccount.get(r.accountId) ?? new Map<string, 'required' | 'forbidden'>();
    m.set(r.dimensionKey, r.requirement);
    byAccount.set(r.accountId, m);
  }
  return (accountId: string) => {
    const effective = new Map<string, 'required' | 'forbidden'>();
    let cursor: string | null | undefined = accountId;
    for (let i = 0; cursor && i < 12; i++) {
      for (const [key, mode] of byAccount.get(cursor) ?? []) {
        if (!effective.has(key)) effective.set(key, mode);
      }
      cursor = parents.get(cursor);
    }
    return effective;
  };
}

export async function checkDimensions(
  ctx: ServiceContext,
  items: readonly DimensionedItem[],
): Promise<DimensionProblem[]> {
  const problems: DimensionProblem[] = [];
  const valuesByKey = new Map<string, Set<string>>();
  for (const item of items) {
    for (const [k, v] of Object.entries(item.dimensions)) {
      const set = valuesByKey.get(k) ?? new Set<string>();
      set.add(v);
      valuesByKey.set(k, set);
    }
  }
  const providers = codeProviders(ctx);
  let data = await dataKeys(ctx);
  if ([...valuesByKey.keys()].some((k) => !providers.has(k) && !data.has(k))) {
    data = await dataKeys(ctx, true);
  }
  const cache = txCache(ctx).validValues;
  for (const [key, values] of valuesByKey) {
    const provider = providers.get(key);
    if (!provider && !data.has(key)) {
      problems.push({ code: 'unknown', key });
      continue;
    }
    const known = cache.get(key) ?? new Set<string>();
    const pending = [...values].filter((v) => !known.has(v)).sort();
    if (!pending.length) continue;
    const invalid = provider
      ? [...(await provider.validate(ctx, pending))]
      : await invalidDataValues(ctx, key, pending);
    for (const v of pending) if (!invalid.includes(v)) known.add(v);
    cache.set(key, known);
    if (invalid.length) problems.push({ code: 'invalid', key, values: invalid.sort() });
  }
  const rulesFor = await ruleResolver(
    ctx,
    items.map((i) => i.accountId),
  );
  for (const item of items) {
    for (const [key, mode] of rulesFor(item.accountId)) {
      const present = item.dimensions[key] !== undefined;
      if (mode === 'required' && !present) {
        problems.push({ code: 'required', key, accountId: item.accountId });
      }
      if (mode === 'forbidden' && present) {
        problems.push({ code: 'forbidden', key, accountId: item.accountId });
      }
    }
  }
  return problems;
}

export function dimensionError(p: DimensionProblem): Error {
  switch (p.code) {
    case 'unknown':
      return new AccountingDimensionUnknown({ key: p.key });
    case 'invalid':
      return new AccountingDimensionValueInvalid({ key: p.key, values: p.values ?? [] });
    case 'required':
      return new AccountingDimensionRequired({ key: p.key, accountId: p.accountId ?? '' });
    case 'forbidden':
      return new AccountingDimensionForbidden({ key: p.key, accountId: p.accountId ?? '' });
  }
}

export async function assertDimensions(
  ctx: ServiceContext,
  items: readonly DimensionedItem[],
): Promise<void> {
  const [first] = await checkDimensions(ctx, items);
  if (first) throw dimensionError(first);
}

const DimensionOutput = z.object({
  key: z.string(),
  label: z.string(),
  source: z.enum(['code', 'data']),
  active: z.boolean(),
});

const Problem = z.object({
  code: z.enum(['unknown', 'invalid', 'required', 'forbidden']),
  key: z.string(),
  values: z.array(z.string()).optional(),
  accountId: z.string().optional(),
});

export const dimensionServices = {
  defineDimension: defineService({
    input: z.object({
      key: DimensionKey,
      label: z.string().min(1).max(200),
      active: z.boolean().default(true),
    }),
    output: DimensionOutput,
    permission: 'accounting.dimension.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      if (codeProviders(ctx).has(input.key)) {
        throw new AccountingDimensionKeyTaken({ key: input.key });
      }
      await ctx.tx
        .insert(dimensionType)
        .values({ organizationId: ctx.organizationId, ...input })
        .onConflictDoUpdate({
          target: [dimensionType.organizationId, dimensionType.key],
          set: { label: input.label, active: input.active, updatedAt: new Date() },
        });
      txCache(ctx).dataDimensions = undefined;
      await ctx.audit({
        action: 'accounting.dimension.defined',
        entity: { type: 'accounting.dimension', id: input.key },
        data: { label: input.label, active: input.active },
      });
      return { ...input, source: 'data' as const };
    },
  }),

  upsertDimensionValue: defineService({
    input: z.object({
      key: DimensionKey,
      code: z.string().min(1).max(255),
      label: z.string().min(1).max(200),
      active: z.boolean().default(true),
      parentCode: z.string().min(1).max(255).nullable().optional(),
    }),
    output: z.object({
      key: z.string(),
      code: z.string(),
      label: z.string(),
      active: z.boolean(),
      parentCode: z.string().nullable(),
    }),
    permission: 'accounting.dimension.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      if (codeProviders(ctx).has(input.key)) {
        throw new AccountingDimensionKeyTaken({ key: input.key });
      }
      const [type] = await ctx.tx
        .select()
        .from(dimensionType)
        .where(
          and(
            eq(dimensionType.organizationId, ctx.organizationId),
            eq(dimensionType.key, input.key),
          ),
        );
      if (!type) throw new AccountingDimensionUnknown({ key: input.key });
      const parentCode = input.parentCode ?? null;
      if (parentCode !== null) {
        const invalid = await invalidDataValues(ctx, input.key, [parentCode]);
        if (invalid.length || parentCode === input.code) {
          throw new AccountingDimensionValueInvalid({ key: input.key, values: [parentCode] });
        }
      }
      const values = { label: input.label, active: input.active, parentCode };
      await ctx.tx
        .insert(dimensionValue)
        .values({
          organizationId: ctx.organizationId,
          typeKey: input.key,
          code: input.code,
          ...values,
        })
        .onConflictDoUpdate({
          target: [dimensionValue.organizationId, dimensionValue.typeKey, dimensionValue.code],
          set: { ...values, updatedAt: new Date() },
        });
      txCache(ctx).validValues.delete(input.key);
      await ctx.audit({
        action: 'accounting.dimension.valueSet',
        entity: { type: 'accounting.dimension', id: input.key },
        data: { code: input.code, active: input.active },
      });
      return { key: input.key, code: input.code, ...values };
    },
  }),

  listDimensions: defineService({
    input: z.object({}),
    output: z.array(DimensionOutput),
    permission: 'accounting.read',
    kind: 'query',
    async handler(_input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(dimensionType)
        .where(eq(dimensionType.organizationId, ctx.organizationId));
      return [
        ...[...codeProviders(ctx).values()].map((p) => ({
          key: p.key,
          label: p.label,
          source: 'code' as const,
          active: true,
        })),
        ...rows.map((r) => ({
          key: r.key,
          label: r.label,
          source: 'data' as const,
          active: r.active,
        })),
      ].sort((a, b) => a.key.localeCompare(b.key));
    },
  }),

  listDimensionValues: defineService({
    input: z.object({
      key: DimensionKey,
      search: z.string().min(1).max(100).optional(),
      limit: z.number().int().min(1).max(1000).default(100),
    }),
    output: z.array(z.object({ value: z.string(), label: z.string() })),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const provider = codeProviders(ctx).get(input.key);
      if (provider) {
        return provider.list
          ? provider.list(ctx, { search: input.search, limit: input.limit })
          : [];
      }
      if (!(await dataKeys(ctx, true)).has(input.key)) {
        throw new AccountingDimensionUnknown({ key: input.key });
      }
      const pattern = input.search ? `%${input.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : '';
      const rows = await ctx.tx
        .select({ value: dimensionValue.code, label: dimensionValue.label })
        .from(dimensionValue)
        .where(
          and(
            eq(dimensionValue.organizationId, ctx.organizationId),
            eq(dimensionValue.typeKey, input.key),
            input.search
              ? or(ilike(dimensionValue.code, pattern), ilike(dimensionValue.label, pattern))
              : undefined,
          ),
        )
        .orderBy(asc(dimensionValue.code))
        .limit(input.limit);
      return rows;
    },
  }),

  validateDimensions: defineService({
    input: z.object({ dimensions: Dimensions, accountId: z.uuid().optional() }),
    output: z.object({ valid: z.boolean(), problems: z.array(Problem) }),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      if (input.accountId) await requireAccount(ctx, input.accountId);
      const problems = await checkDimensions(ctx, [
        {
          accountId: input.accountId ?? '00000000-0000-0000-0000-000000000000',
          dimensions: input.dimensions,
        },
      ]);
      return { valid: problems.length === 0, problems };
    },
  }),

  setAccountDimensionRequirement: defineService({
    input: z.object({
      accountId: z.uuid(),
      key: DimensionKey,
      mode: z.enum(['required', 'forbidden']).nullable(),
    }),
    output: z.array(
      z.object({ accountId: z.string(), key: z.string(), mode: z.enum(['required', 'forbidden']) }),
    ),
    permission: 'accounting.dimension.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      await requireAccount(ctx, input.accountId);
      if (!codeProviders(ctx).has(input.key) && !(await dataKeys(ctx, true)).has(input.key)) {
        throw new AccountingDimensionUnknown({ key: input.key });
      }
      if (input.mode === null) {
        await ctx.tx
          .delete(accountDimensionRequirement)
          .where(
            and(
              eq(accountDimensionRequirement.accountId, input.accountId),
              eq(accountDimensionRequirement.dimensionKey, input.key),
            ),
          );
      } else {
        await ctx.tx
          .insert(accountDimensionRequirement)
          .values({
            organizationId: ctx.organizationId,
            accountId: input.accountId,
            dimensionKey: input.key,
            requirement: input.mode,
          })
          .onConflictDoUpdate({
            target: [
              accountDimensionRequirement.accountId,
              accountDimensionRequirement.dimensionKey,
            ],
            set: { requirement: input.mode, updatedAt: new Date() },
          });
      }
      await ctx.audit({
        action: 'accounting.dimensionRule.set',
        entity: { type: 'accounting.account', id: input.accountId },
        data: { key: input.key, mode: input.mode },
      });
      const rows = await ctx.tx
        .select({
          accountId: accountDimensionRequirement.accountId,
          key: accountDimensionRequirement.dimensionKey,
          mode: accountDimensionRequirement.requirement,
        })
        .from(accountDimensionRequirement)
        .where(
          and(
            eq(accountDimensionRequirement.organizationId, ctx.organizationId),
            eq(accountDimensionRequirement.accountId, input.accountId),
          ),
        )
        .orderBy(asc(accountDimensionRequirement.dimensionKey));
      return rows;
    },
  }),
};
