// SPDX-License-Identifier: MIT
import {
  Conflict,
  defineService,
  NotFound,
  queryBoolean,
  uuidv7,
  ValidationFailed,
} from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { ledgerRef } from '@counterbook/ledger';
import { builtInRoles, PartyRoleUnknown, partyRef, rolesPoint } from '@counterbook/party';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireSettings } from './calendar.js';
import {
  accountCreated,
  AccountingAccountInactive,
  AccountingAccountInUse,
  AccountingAccountIsGroup,
  AccountingAccountNotFound,
  AccountingAccountParentInvalid,
  AccountingCoaAlreadyApplied,
  AccountingCoaTemplateInvalid,
  AccountingMappingKeyUnknown,
  AccountingMappingAmbiguous,
  AccountingMappingMissing,
  AccountingNotSetUp,
  AccountingPartyNotAllowed,
  AccountingPartyRoleMissing,
  AccountingSubtypeNotAllowed,
  accountSubtypesPoint,
  accountUpdated,
  builtInMappingKeys,
  builtInSubtypes,
  coaTemplatesPoint,
  Dimensions,
  mappingKeysPoint,
} from './model.js';
import type {
  AccountRef,
  AccountSubtype,
  AccountType,
  CashFlowCategory,
  MappingKey,
} from './model.js';
import {
  account,
  ACCOUNT_TYPES,
  defaultAccount,
  CASH_FLOW_CATEGORIES,
  partyDefaultAccount,
  settings,
} from './schema.js';

export type AccountRow = typeof account.$inferSelect;

const MAX_DEPTH = 10;

export function subtypeRegistry(ctx: ServiceContext): Map<string, AccountSubtype> {
  const map = new Map(builtInSubtypes.map((s) => [s.id, s]));
  for (const s of ctx.extensions(accountSubtypesPoint)) if (!map.has(s.id)) map.set(s.id, s);
  return map;
}

export function mappingKeyRegistry(ctx: ServiceContext): Map<string, MappingKey> {
  const map = new Map<string, MappingKey>();
  for (const k of [...builtInMappingKeys, ...ctx.extensions(mappingKeysPoint)]) {
    const prev = map.get(k.key);
    map.set(
      k.key,
      prev
        ? {
            key: k.key,
            subtypes: [...new Set([...(prev.subtypes ?? []), ...(k.subtypes ?? [])])],
            required: Boolean(prev.required) || Boolean(k.required),
          }
        : k,
    );
  }
  return map;
}

export async function allAccounts(ctx: ServiceContext): Promise<AccountRow[]> {
  return ctx.tx
    .select()
    .from(account)
    .where(eq(account.organizationId, ctx.organizationId))
    .orderBy(asc(account.code));
}

export async function accountsByIds(
  ctx: ServiceContext,
  ids: readonly string[],
): Promise<Map<string, AccountRow>> {
  if (!ids.length) return new Map();
  const rows = await ctx.tx
    .select()
    .from(account)
    .where(and(eq(account.organizationId, ctx.organizationId), inArray(account.id, [...ids])));
  return new Map(rows.map((r) => [r.id, r]));
}

export async function requireAccount(ctx: ServiceContext, id: string): Promise<AccountRow> {
  const row = (await accountsByIds(ctx, [id])).get(id);
  if (!row) throw new AccountingAccountNotFound({ account: id });
  return row;
}

async function accountByCode(ctx: ServiceContext, code: string): Promise<AccountRow | undefined> {
  const [row] = await ctx.tx
    .select()
    .from(account)
    .where(and(eq(account.organizationId, ctx.organizationId), eq(account.code, code)));
  return row;
}

export async function hasPostings(ctx: ServiceContext, accountId: string): Promise<boolean> {
  const page = await ctx.plugin(ledgerRef).listPostings({
    book: 'gl',
    accountPrefix: `acct:${accountId}`,
    limit: 1,
  });
  return page.items.length > 0;
}

export function postable(row: AccountRow, options: { allowInactive?: boolean } = {}): void {
  if (row.isGroup) throw new AccountingAccountIsGroup({ accountId: row.id });
  if (row.status !== 'active' && !options.allowInactive) {
    throw new AccountingAccountInactive({ accountId: row.id });
  }
}

export async function resolveAccount(
  ctx: ServiceContext,
  ref: AccountRef,
  options: { dimensions?: Readonly<Record<string, string>>; partyId?: string | undefined } = {},
): Promise<AccountRow> {
  if ('id' in ref) return requireAccount(ctx, ref.id);
  if ('code' in ref) {
    const row = await accountByCode(ctx, ref.code);
    if (!row) throw new AccountingAccountNotFound({ account: ref.code });
    return row;
  }
  const key = mappingKeyRegistry(ctx).get(ref.mapping);
  if (options.partyId) {
    const rows = await ctx.tx
      .select({ a: account })
      .from(partyDefaultAccount)
      .innerJoin(account, eq(account.id, partyDefaultAccount.accountId))
      .where(
        and(
          eq(partyDefaultAccount.organizationId, ctx.organizationId),
          eq(partyDefaultAccount.partyId, options.partyId),
        ),
      );
    const fits = rows.filter((r) => !key?.subtypes || key.subtypes.includes(r.a.subtype ?? ''));
    if (fits.length === 1 && fits[0]) return fits[0].a;
  }
  const mappings = await ctx.tx
    .select({ a: account, dimensions: defaultAccount.dimensions })
    .from(defaultAccount)
    .innerJoin(account, eq(account.id, defaultAccount.accountId))
    .where(
      and(
        eq(defaultAccount.organizationId, ctx.organizationId),
        eq(defaultAccount.purpose, ref.mapping),
      ),
    );
  const dims = options.dimensions ?? {};
  // The most specific narrowed mapping wins. Two equally specific mappings that match the same
  // line and name different accounts are ambiguous: refuse rather than pick by row order.
  const matching = mappings.filter((m) => {
    const entries = Object.entries(m.dimensions);
    return entries.length > 0 && entries.every(([k, v]) => dims[k] === v);
  });
  const specificity = Math.max(0, ...matching.map((m) => Object.keys(m.dimensions).length));
  const best = matching.filter((m) => Object.keys(m.dimensions).length === specificity);
  const accountIds = [...new Set(best.map((m) => m.a.id))].sort();
  if (accountIds.length > 1) {
    throw new AccountingMappingAmbiguous({ key: ref.mapping, accountIds });
  }
  const fallback = mappings.find((m) => Object.keys(m.dimensions).length === 0);
  const hit = best[0] ?? fallback;
  if (!hit) throw new AccountingMappingMissing({ key: ref.mapping });
  return hit.a;
}

export const AccountOutput = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  type: z.enum(ACCOUNT_TYPES),
  subtype: z.string().nullable(),
  parentId: z.string().nullable(),
  isGroup: z.boolean(),
  status: z.enum(['active', 'inactive']),
  partyRole: z.string().nullable(),
  cashFlowCategory: z.enum(CASH_FLOW_CATEGORIES).nullable(),
  currency: z.string().nullable(),
  description: z.string().nullable(),
  templateKey: z.string().nullable(),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  depth: z.number().int(),
});
export type AccountOutput = z.output<typeof AccountOutput>;

export function depthOf(row: AccountRow, byId: ReadonlyMap<string, AccountRow>): number {
  let depth = 1;
  let current = row.parentId ? byId.get(row.parentId) : undefined;
  while (current && depth <= MAX_DEPTH + 1) {
    depth++;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return depth;
}

function toOutput(row: AccountRow, byId: ReadonlyMap<string, AccountRow>): AccountOutput {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    subtype: row.subtype,
    parentId: row.parentId,
    isGroup: row.isGroup,
    status: row.status,
    partyRole: row.partyRole,
    cashFlowCategory: row.cashFlowCategory,
    currency: row.currency,
    description: row.description,
    templateKey: row.chartTemplateKey,
    customFields: row.customFields,
    depth: depthOf(row, byId),
  };
}

async function output(ctx: ServiceContext, id: string): Promise<AccountOutput> {
  const rows = await allAccounts(ctx);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const row = byId.get(id);
  if (!row) throw new AccountingAccountNotFound({ account: id });
  return toOutput(row, byId);
}

export function treeOrder(rows: readonly AccountRow[]): AccountRow[] {
  const children = new Map<string | null, AccountRow[]>();
  const ids = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const parent = r.parentId && ids.has(r.parentId) ? r.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(r);
    children.set(parent, list);
  }
  const out: AccountRow[] = [];
  const walk = (parent: string | null) => {
    for (const r of (children.get(parent) ?? []).sort((a, b) => a.code.localeCompare(b.code))) {
      out.push(r);
      walk(r.id);
    }
  };
  walk(null);
  return out;
}

interface AccountFields {
  code: string;
  name: string;
  type: AccountType;
  subtype: string | null;
  parentId: string | null;
  isGroup: boolean;
  partyRole: string | null;
  cashFlowCategory: CashFlowCategory | null;
  description: string | null;
}

function knownRole(ctx: ServiceContext, role: string): boolean {
  return [...builtInRoles, ...ctx.extensions(rolesPoint)].some((r) => r.id === role);
}

function validateFields(
  ctx: ServiceContext,
  id: string,
  f: AccountFields,
  partyRoleGiven: boolean,
  rows: readonly AccountRow[],
): AccountFields {
  const byId = new Map(rows.map((r) => [r.id, r]));
  let partyRole = f.partyRole;
  let cashFlowCategory = f.cashFlowCategory;
  if (!f.isGroup && !f.subtype) {
    throw new AccountingSubtypeNotAllowed({ subtype: '', type: f.type, reason: 'required' });
  }
  if (f.subtype) {
    const st = subtypeRegistry(ctx).get(f.subtype);
    if (!st) throw new AccountingSubtypeNotAllowed({ subtype: f.subtype, reason: 'unknown' });
    if (!st.types.includes(f.type)) {
      throw new AccountingSubtypeNotAllowed({ subtype: f.subtype, type: f.type, reason: 'type' });
    }
    if (st.unique && rows.some((r) => r.id !== id && r.subtype === f.subtype)) {
      throw new AccountingSubtypeNotAllowed({ subtype: f.subtype, reason: 'unique' });
    }
    if (!f.isGroup && st.partyLedger) {
      partyRole = partyRole ?? st.partyLedger.defaultRole ?? null;
      if (!partyRole) {
        throw new AccountingSubtypeNotAllowed({
          subtype: f.subtype,
          reason: 'party_role_required',
        });
      }
    } else if (partyRole && partyRoleGiven) {
      throw new AccountingPartyNotAllowed({ accountId: id });
    } else {
      partyRole = null;
    }
    cashFlowCategory = cashFlowCategory ?? (f.isGroup ? null : st.cashFlowCategory);
  } else if (partyRole) {
    throw new AccountingPartyNotAllowed({ accountId: id });
  }
  if (partyRole && !knownRole(ctx, partyRole)) throw new PartyRoleUnknown({ role: partyRole });
  if (f.parentId) {
    const parent = byId.get(f.parentId);
    if (!parent) throw new AccountingAccountParentInvalid({ accountId: id, reason: 'not_found' });
    if (!parent.isGroup) {
      throw new AccountingAccountParentInvalid({ accountId: id, reason: 'not_group' });
    }
    if (parent.type !== f.type) {
      throw new AccountingAccountParentInvalid({ accountId: id, reason: 'type_mismatch' });
    }
    let cursor: AccountRow | undefined = parent;
    while (cursor) {
      if (cursor.id === id) {
        throw new AccountingAccountParentInvalid({ accountId: id, reason: 'cycle' });
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    if (depthOf(parent, byId) + subtreeHeight(id, rows) > MAX_DEPTH) {
      throw new AccountingAccountParentInvalid({ accountId: id, reason: 'too_deep' });
    }
  }
  return { ...f, partyRole, cashFlowCategory };
}

function subtreeHeight(id: string, rows: readonly AccountRow[]): number {
  const kids = rows.filter((r) => r.parentId === id);
  return 1 + Math.max(0, ...kids.map((k) => subtreeHeight(k.id, rows)));
}

export const AccountInput = z.object({
  id: z.uuid().optional(),
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(200),
  type: z.enum(ACCOUNT_TYPES),
  subtype: z.string().min(1).max(64).optional(),
  parentId: z.uuid().optional(),
  parentCode: z.string().min(1).max(32).optional(),
  isGroup: z.boolean().optional(),
  partyRole: z.string().min(1).max(64).optional(),
  cashFlowCategory: z.enum(CASH_FLOW_CATEGORIES).optional(),
  description: z.string().max(2000).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

export async function insertAccount(
  ctx: ServiceContext,
  input: z.output<typeof AccountInput> & { templateKey?: string },
): Promise<string> {
  await requireSettings(ctx);
  const rows = await allAccounts(ctx);
  if (rows.some((r) => r.code === input.code)) {
    throw new Conflict({ reason: `account code ${input.code} exists` });
  }
  const id = input.id ?? uuidv7();
  let parentId = input.parentId ?? null;
  if (!parentId && input.parentCode) {
    parentId = rows.find((r) => r.code === input.parentCode)?.id ?? null;
    if (!parentId) {
      throw new AccountingAccountParentInvalid({ accountId: id, reason: 'not_found' });
    }
  }
  const fields = validateFields(
    ctx,
    id,
    {
      code: input.code,
      name: input.name,
      type: input.type,
      subtype: input.subtype ?? null,
      parentId,
      isGroup: input.isGroup ?? false,
      partyRole: input.partyRole ?? null,
      cashFlowCategory: input.cashFlowCategory ?? null,
      description: input.description ?? null,
    },
    input.partyRole !== undefined,
    rows,
  );
  const { customFields } = ctx.extensionFields.parse(
    'accounting.account',
    input.customFields ?? {},
  );
  await ctx.tx.insert(account).values({
    id,
    organizationId: ctx.organizationId,
    ...fields,
    chartTemplateKey: input.templateKey ?? null,
    customFields,
  });
  await ctx.audit({
    action: 'accounting.account.created',
    entity: { type: 'accounting.account', id },
    data: { code: fields.code, type: fields.type, subtype: fields.subtype },
  });
  await ctx.emit(accountCreated, { accountId: id, code: fields.code, type: fields.type });
  return id;
}

async function setMapping(
  ctx: ServiceContext,
  key: string,
  accountId: string,
  dimensions: Record<string, string>,
): Promise<void> {
  const def = mappingKeyRegistry(ctx).get(key);
  if (!def) throw new AccountingMappingKeyUnknown({ key });
  if (Object.keys(dimensions).length > 1) {
    throw new ValidationFailed({
      issues: [{ path: ['dimensions'], message: 'At most one dimension', code: 'too_big' }],
    });
  }
  const row = await requireAccount(ctx, accountId);
  postable(row);
  if (def.subtypes?.length && !def.subtypes.includes(row.subtype ?? '')) {
    throw new AccountingSubtypeNotAllowed({
      subtype: row.subtype ?? '',
      reason: `mapping:${key}`,
    });
  }
  await ctx.tx
    .insert(defaultAccount)
    .values({
      id: uuidv7(),
      organizationId: ctx.organizationId,
      purpose: key,
      dimensions,
      accountId,
    })
    .onConflictDoUpdate({
      target: [defaultAccount.organizationId, defaultAccount.purpose, defaultAccount.dimensions],
      set: { accountId, updatedAt: new Date() },
    });
  await ctx.audit({
    action: 'accounting.mapping.set',
    entity: { type: 'accounting.mapping', id: key },
    data: { accountId, dimensions },
  });
}

const MappingOutput = z.object({
  key: z.string(),
  accountId: z.string(),
  dimensions: z.record(z.string(), z.string()),
});

async function listMappings(ctx: ServiceContext) {
  const rows = await ctx.tx
    .select()
    .from(defaultAccount)
    .where(eq(defaultAccount.organizationId, ctx.organizationId))
    .orderBy(asc(defaultAccount.purpose));
  return rows.map((r) => ({ key: r.purpose, accountId: r.accountId, dimensions: r.dimensions }));
}

const TemplateResult = z.object({
  templateId: z.string(),
  accounts: z.array(z.object({ key: z.string(), id: z.string(), code: z.string() })),
  mappings: z.array(MappingOutput),
});

export const accountServices = {
  createAccount: defineService({
    input: AccountInput,
    output: AccountOutput,
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const existing = (await accountsByIds(ctx, [input.id])).get(input.id);
        if (existing) {
          if (existing.code === input.code && existing.type === input.type) {
            return output(ctx, existing.id);
          }
          throw new Conflict({ reason: 'account id exists with other content' });
        }
      }
      return output(ctx, await insertAccount(ctx, input));
    },
  }),

  updateAccount: defineService({
    input: z.object({
      accountId: z.uuid(),
      code: z.string().trim().min(1).max(32).optional(),
      name: z.string().trim().min(1).max(200).optional(),
      type: z.enum(ACCOUNT_TYPES).optional(),
      subtype: z.string().min(1).max(64).nullable().optional(),
      parentId: z.uuid().nullable().optional(),
      isGroup: z.boolean().optional(),
      partyRole: z.string().min(1).max(64).nullable().optional(),
      cashFlowCategory: z.enum(CASH_FLOW_CATEGORIES).nullable().optional(),
      description: z.string().max(2000).nullable().optional(),
      status: z.enum(['active', 'inactive']).optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: AccountOutput,
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      const [row] = await ctx.tx
        .select()
        .from(account)
        .where(and(eq(account.organizationId, ctx.organizationId), eq(account.id, input.accountId)))
        .for('update');
      if (!row) throw new AccountingAccountNotFound({ account: input.accountId });
      const rows = await allAccounts(ctx);
      const changed = (Object.keys(input) as (keyof typeof input)[]).filter(
        (k) =>
          k !== 'accountId' && input[k] !== undefined && input[k] !== row[k as keyof AccountRow],
      );
      const financial = ['type', 'subtype', 'partyRole', 'isGroup'].filter((f) =>
        changed.includes(f as keyof typeof input),
      );
      if (financial.length && (await hasPostings(ctx, row.id))) {
        throw new AccountingAccountInUse({ accountId: row.id, field: financial[0] ?? '' });
      }
      const hasChildren = rows.some((r) => r.parentId === row.id);
      if (hasChildren && (input.isGroup === false || (input.type && input.type !== row.type))) {
        throw new AccountingAccountParentInvalid({ accountId: row.id, reason: 'has_children' });
      }
      if (input.code && input.code !== row.code && rows.some((r) => r.code === input.code)) {
        throw new Conflict({ reason: `account code ${input.code} exists` });
      }
      const fields = validateFields(
        ctx,
        row.id,
        {
          code: input.code ?? row.code,
          name: input.name ?? row.name,
          type: input.type ?? row.type,
          subtype: input.subtype === undefined ? row.subtype : input.subtype,
          parentId: input.parentId === undefined ? row.parentId : input.parentId,
          isGroup: input.isGroup ?? row.isGroup,
          partyRole: input.partyRole === undefined ? row.partyRole : input.partyRole,
          cashFlowCategory:
            input.cashFlowCategory === undefined ? row.cashFlowCategory : input.cashFlowCategory,
          description: input.description === undefined ? row.description : input.description,
        },
        input.partyRole !== undefined && input.partyRole !== null,
        rows,
      );
      const customFields =
        input.customFields === undefined
          ? row.customFields
          : ctx.extensionFields.parse('accounting.account', input.customFields).customFields;
      await ctx.tx
        .update(account)
        .set({ ...fields, status: input.status ?? row.status, customFields, updatedAt: new Date() })
        .where(eq(account.id, row.id));
      await ctx.audit({
        action: 'accounting.account.updated',
        entity: { type: 'accounting.account', id: row.id },
        data: { fields: changed },
      });
      await ctx.emit(accountUpdated, { accountId: row.id, fields: changed.map(String) });
      return output(ctx, row.id);
    },
  }),

  deactivateAccount: defineService({
    input: z.object({ accountId: z.uuid() }),
    output: AccountOutput,
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await requireAccount(ctx, input.accountId);
      if (row.status !== 'inactive') {
        await ctx.tx
          .update(account)
          .set({ status: 'inactive', updatedAt: new Date() })
          .where(eq(account.id, row.id));
        await ctx.audit({
          action: 'accounting.account.deactivated',
          entity: { type: 'accounting.account', id: row.id },
        });
        await ctx.emit(accountUpdated, { accountId: row.id, fields: ['status'] });
      }
      return output(ctx, row.id);
    },
  }),

  getAccount: defineService({
    input: z.union([z.object({ accountId: z.uuid() }), z.object({ code: z.string().min(1) })]),
    output: AccountOutput,
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const row =
        'accountId' in input
          ? await requireAccount(ctx, input.accountId)
          : await accountByCode(ctx, input.code);
      if (!row) throw new AccountingAccountNotFound({ account: 'code' in input ? input.code : '' });
      return output(ctx, row.id);
    },
  }),

  listAccounts: defineService({
    input: z.object({
      type: z.enum(ACCOUNT_TYPES).optional(),
      status: z.enum(['active', 'inactive']).optional(),
      leavesOnly: queryBoolean().optional(),
    }),
    output: z.array(AccountOutput),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await allAccounts(ctx);
      const byId = new Map(rows.map((r) => [r.id, r]));
      return treeOrder(rows)
        .filter(
          (r) =>
            (!input.type || r.type === input.type) &&
            (!input.status || r.status === input.status) &&
            (!input.leavesOnly || !r.isGroup),
        )
        .map((r) => toOutput(r, byId));
    },
  }),

  listCoaTemplates: defineService({
    input: z.object({}),
    output: z.array(z.object({ id: z.string(), label: z.string(), accounts: z.number().int() })),
    permission: 'accounting.read',
    kind: 'query',
    handler: (_input, ctx) =>
      Promise.resolve(
        ctx
          .extensions(coaTemplatesPoint)
          .map((t) => ({ id: t.id, label: t.label, accounts: t.accounts.length })),
      ),
  }),

  applyCoaTemplate: defineService({
    input: z.object({ templateId: z.string().min(1) }),
    output: TemplateResult,
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      const [s] = await ctx.tx
        .select()
        .from(settings)
        .where(eq(settings.organizationId, ctx.organizationId))
        .for('update');
      if (!s) throw new AccountingNotSetUp();
      const template = ctx.extensions(coaTemplatesPoint).find((t) => t.id === input.templateId);
      if (!template) throw new NotFound({ entity: 'accounting.coaTemplate', id: input.templateId });
      const result = async () => {
        const rows = (await allAccounts(ctx)).filter((r) => r.chartTemplateKey !== null);
        return {
          templateId: template.id,
          accounts: rows.map((r) => ({ key: r.chartTemplateKey ?? '', id: r.id, code: r.code })),
          mappings: await listMappings(ctx),
        };
      };
      if (s.chartOfAccountsTemplateId) {
        if (s.chartOfAccountsTemplateId !== template.id) {
          throw new AccountingCoaAlreadyApplied({
            applied: s.chartOfAccountsTemplateId,
            requested: template.id,
          });
        }
        return result();
      }
      const ids = new Map<string, string>();
      const pending = [...template.accounts];
      while (pending.length) {
        const index = pending.findIndex((a) => !a.parentKey || ids.has(a.parentKey));
        const next = pending[index];
        if (!next) {
          throw new AccountingCoaTemplateInvalid({
            templateId: template.id,
            reason: `unresolved parent for ${pending[0]?.key ?? ''}`,
          });
        }
        pending.splice(index, 1);
        if (ids.has(next.key)) {
          throw new AccountingCoaTemplateInvalid({
            templateId: template.id,
            reason: `duplicate key ${next.key}`,
          });
        }
        const parentId = next.parentKey ? ids.get(next.parentKey) : undefined;
        const id = await insertAccount(ctx, {
          code: next.code,
          name: next.name,
          type: next.type,
          templateKey: next.key,
          ...(next.subtype ? { subtype: next.subtype } : {}),
          ...(parentId ? { parentId } : {}),
          ...(next.isGroup ? { isGroup: true } : {}),
          ...(next.partyRole ? { partyRole: next.partyRole } : {}),
          ...(next.cashFlowCategory ? { cashFlowCategory: next.cashFlowCategory } : {}),
          ...(next.description ? { description: next.description } : {}),
        });
        ids.set(next.key, id);
      }
      for (const [key, accountKey] of Object.entries(template.mappings ?? {})) {
        const accountId = ids.get(accountKey);
        if (!accountId) {
          throw new AccountingCoaTemplateInvalid({
            templateId: template.id,
            reason: `mapping ${key} names unknown account ${accountKey}`,
          });
        }
        await setMapping(ctx, key, accountId, {});
      }
      await ctx.tx
        .update(settings)
        .set({ chartOfAccountsTemplateId: template.id, updatedAt: new Date() })
        .where(eq(settings.organizationId, ctx.organizationId));
      await ctx.audit({
        action: 'accounting.coaTemplate.applied',
        entity: { type: 'accounting.coaTemplate', id: template.id },
        data: { accounts: ids.size },
      });
      return result();
    },
  }),

  setDefaultAccount: defineService({
    input: z.object({
      key: z.string().min(1).max(128),
      accountId: z.uuid(),
      dimensions: Dimensions.optional(),
    }),
    output: z.array(MappingOutput),
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      await setMapping(ctx, input.key, input.accountId, input.dimensions ?? {});
      return listMappings(ctx);
    },
  }),

  listDefaultAccounts: defineService({
    input: z.object({}),
    output: z.object({
      mappings: z.array(MappingOutput),
      keys: z.array(
        z.object({
          key: z.string(),
          subtypes: z.array(z.string()),
          required: z.boolean(),
          mapped: z.boolean(),
        }),
      ),
    }),
    permission: 'accounting.read',
    kind: 'query',
    async handler(_input, ctx) {
      const mappings = await listMappings(ctx);
      const keys = [...mappingKeyRegistry(ctx).values()]
        .map((k) => ({
          key: k.key,
          subtypes: [...(k.subtypes ?? [])],
          required: Boolean(k.required),
          mapped: mappings.some((m) => m.key === k.key && !Object.keys(m.dimensions).length),
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
      return { mappings, keys };
    },
  }),

  setPartyDefaultAccount: defineService({
    input: z.object({ partyId: z.uuid(), role: z.string().min(1).max(64), accountId: z.uuid() }),
    output: z.object({ partyId: z.string(), role: z.string(), accountId: z.string() }),
    permission: 'accounting.account.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await requireSettings(ctx);
      const row = await requireAccount(ctx, input.accountId);
      postable(row);
      if (row.partyRole !== input.role) throw new AccountingPartyNotAllowed({ accountId: row.id });
      const [p] = await ctx.plugin(partyRef).getMany({ partyIds: [input.partyId] });
      if (!p) throw new NotFound({ entity: 'party.party', id: input.partyId });
      if (!p.roles.some((r) => r.role === input.role && r.active)) {
        throw new AccountingPartyRoleMissing({ partyId: p.id, role: input.role });
      }
      await ctx.tx
        .insert(partyDefaultAccount)
        .values({ organizationId: ctx.organizationId, ...input })
        .onConflictDoUpdate({
          target: [partyDefaultAccount.partyId, partyDefaultAccount.role],
          set: { accountId: input.accountId, updatedAt: new Date() },
        });
      await ctx.audit({
        action: 'accounting.partyDefaultAccount.set',
        entity: { type: 'party.party', id: input.partyId },
        data: { role: input.role, accountId: input.accountId },
      });
      return input;
    },
  }),
};
