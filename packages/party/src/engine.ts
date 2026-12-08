// SPDX-License-Identifier: MIT
import { storeExtensionPii, uuidv7 } from '@counterbook/core';
import type { ExtensionPiiRefs, ParsedExtensionFields, ServiceContext } from '@counterbook/core';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  builtInRoles,
  identifierTypesPoint,
  PartyIdentifierDuplicate,
  PartyIdentifierInvalid,
  PartyIdentifierTypeUnknown,
  PartyNotFound,
  PartyPayoutInvalid,
  PartyPayoutTypeUnknown,
  PartyRoleTermsInvalid,
  PartyRoleUnknown,
  PartyVersionConflict,
  payoutMethodTypesPoint,
  rolesPoint,
  validatorsPoint,
} from './model.js';
import type {
  IdentifierType,
  PartyAction,
  PartyKind,
  PartyRoleType,
  PartySnapshot,
  PayoutMethodType,
} from './model.js';
import { address, contact, party, partyRole, payoutMethod, taxIdentifier } from './schema.js';

export const SUBJECT = 'party.party';

export type PartyRow = typeof party.$inferSelect;

export const ContactInput = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(320).optional(),
  phone: z.string().trim().min(3).max(40).optional(),
  title: z.string().max(100).optional(),
  purposes: z.array(z.string().min(1).max(40)).max(10).optional(),
  isPrimary: z.boolean().optional(),
});
export type ContactInput = z.infer<typeof ContactInput>;

export const AddressInput = z.object({
  purpose: z.enum(['billing', 'shipping', 'registered', 'other']),
  lines: z.array(z.string().trim().min(1).max(200)).min(1).max(5),
  city: z.string().max(100).optional(),
  region: z.string().max(100).optional(),
  postalCode: z.string().max(20).optional(),
  country: z.string().regex(/^[A-Z]{2}$/, 'an ISO 3166-1 alpha-2 country code'),
  isDefault: z.boolean().optional(),
});
export type AddressInput = z.infer<typeof AddressInput>;

export const TaxIdentifierInput = z.object({
  type: z.string().min(1).max(64),
  value: z.string().trim().min(1).max(100),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
});
export type TaxIdentifierInput = z.infer<typeof TaxIdentifierInput>;

export const PayoutMethodInput = z.object({
  type: z.string().min(1).max(64),
  details: z.unknown(),
  isDefault: z.boolean().optional(),
});
export type PayoutMethodInput = z.infer<typeof PayoutMethodInput>;

export const RoleInput = z.object({
  role: z.string().min(1).max(64),
  terms: z.unknown().optional(),
});

export function roleTypes(ctx: ServiceContext): Map<string, PartyRoleType> {
  return new Map([...builtInRoles, ...ctx.extensions(rolesPoint)].map((r) => [r.id, r]));
}

export function parseTerms(ctx: ServiceContext, role: string, terms: unknown): unknown {
  const type = roleTypes(ctx).get(role);
  if (!type) throw new PartyRoleUnknown({ role });
  const parsed = type.terms.safeParse(terms ?? {});
  if (!parsed.success) {
    throw new PartyRoleTermsInvalid({
      role,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(terms)'}: ${i.message}`),
    });
  }
  return parsed.data;
}

function identifierType(ctx: ServiceContext, type: string): IdentifierType {
  const found = ctx.extensions(identifierTypesPoint).find((t) => t.id === type);
  if (!found) throw new PartyIdentifierTypeUnknown({ type });
  return found;
}

function payoutType(ctx: ServiceContext, type: string): PayoutMethodType {
  const found = ctx.extensions(payoutMethodTypesPoint).find((t) => t.id === type);
  if (!found) throw new PartyPayoutTypeUnknown({ type });
  return found;
}

export async function loadParty(
  ctx: ServiceContext,
  partyId: string,
  lock = false,
): Promise<PartyRow> {
  const q = ctx.tx
    .select()
    .from(party)
    .where(and(eq(party.id, partyId), eq(party.organizationId, ctx.organizationId)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new PartyNotFound({ partyId });
  return row;
}

export async function touch(
  ctx: ServiceContext,
  row: PartyRow,
  expectedVersion?: number,
): Promise<void> {
  if (expectedVersion !== undefined && expectedVersion !== row.version) {
    throw new PartyVersionConflict({ partyId: row.id, expected: expectedVersion });
  }
  await ctx.tx
    .update(party)
    .set({ version: row.version + 1, updatedAt: sql`now()` })
    .where(eq(party.id, row.id));
}

export async function snapshot(ctx: ServiceContext, partyId: string): Promise<PartySnapshot> {
  const row = await loadParty(ctx, partyId);
  const roles = await ctx.tx
    .select({ role: partyRole.role, terms: partyRole.terms, active: partyRole.active })
    .from(partyRole)
    .where(eq(partyRole.partyId, partyId))
    .orderBy(asc(partyRole.role));
  const ids = await ctx.tx
    .select({ type: taxIdentifier.type })
    .from(taxIdentifier)
    .where(eq(taxIdentifier.partyId, partyId));
  const payouts = await ctx.tx
    .select({ type: payoutMethod.type })
    .from(payoutMethod)
    .where(and(eq(payoutMethod.partyId, partyId), eq(payoutMethod.active, true)));
  const addresses = await ctx.tx
    .select({ country: address.country })
    .from(address)
    .where(eq(address.partyId, partyId));
  return {
    id: row.id,
    kind: row.kind,
    code: row.code,
    displayName: row.displayName,
    status: row.status,
    roles,
    taxIdentifierTypes: [...new Set(ids.map((i) => i.type))],
    payoutMethodTypes: [...new Set(payouts.map((p) => p.type))],
    addressCountries: [...new Set(addresses.map((a) => a.country))],
  };
}

export async function validate(
  ctx: ServiceContext,
  action: PartyAction,
  partyId: string,
): Promise<void> {
  const validators = ctx.extensions(validatorsPoint);
  if (validators.length === 0) return;
  const current = await snapshot(ctx, partyId);
  for (const v of validators) await v.check(ctx, { action, party: current });
}

/** The next free number from the party series, skipping codes already taken by hand. */
async function nextFreeCode(ctx: ServiceContext): Promise<string> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const code = await ctx.numbering.next('party.code');
    const [taken] = await ctx.tx
      .select({ id: party.id })
      .from(party)
      .where(and(eq(party.organizationId, ctx.organizationId), eq(party.code, code)))
      .limit(1);
    if (!taken) return code;
  }
  throw new Error('party.code: no free number in 1000 attempts');
}

/**
 * Stores extension fields marked `pii` in the PII store with core's helper. With
 * `replaceAll`, fields that are not given are erased (an update replaces the whole `customFields`).
 */
export function storeCustomFieldsPrivate(
  ctx: ServiceContext,
  partyId: string,
  pii: ParsedExtensionFields['pii'],
  existing: ExtensionPiiRefs,
  replaceAll: boolean,
): Promise<ExtensionPiiRefs> {
  return storeExtensionPii(ctx, {
    subjectType: SUBJECT,
    subjectId: partyId,
    fieldPrefix: 'party.customFields',
    values: pii,
    existing,
    replaceAll,
  });
}

export async function insertParty(
  ctx: ServiceContext,
  input: {
    kind: PartyKind;
    displayName: string;
    legalName?: string | undefined;
    code?: string | undefined;
    notes?: string | undefined;
    customFields: Record<string, Record<string, unknown>>;
    pii?: ParsedExtensionFields['pii'] | undefined;
  },
): Promise<string> {
  const id = uuidv7();
  const code = input.code ?? (await nextFreeCode(ctx));
  const personal = input.kind === 'person' && input.legalName !== undefined;
  await ctx.tx.insert(party).values({
    id,
    organizationId: ctx.organizationId,
    kind: input.kind,
    code,
    displayName: input.displayName,
    legalName: personal ? null : (input.legalName ?? null),
    legalNameEncryptedId: personal
      ? await ctx.pii.put({
          subjectType: SUBJECT,
          subjectId: id,
          field: 'party.legalName',
          value: input.legalName,
        })
      : null,
    notes: input.notes ?? null,
    customFields: input.customFields,
    customFieldsPrivate: input.pii?.length
      ? await storeCustomFieldsPrivate(ctx, id, input.pii, {}, false)
      : {},
  });
  return id;
}

export async function insertRole(
  ctx: ServiceContext,
  partyId: string,
  role: string,
  terms: unknown,
): Promise<void> {
  await ctx.tx.insert(partyRole).values({
    partyId,
    role,
    organizationId: ctx.organizationId,
    terms: parseTerms(ctx, role, terms),
  });
}

async function putPersonal(
  ctx: ServiceContext,
  partyId: string,
  field: string,
  value: unknown,
): Promise<string> {
  return ctx.pii.put({ subjectType: SUBJECT, subjectId: partyId, field, value });
}

export async function insertContact(
  ctx: ServiceContext,
  partyId: string,
  input: ContactInput,
): Promise<string> {
  const id = uuidv7();
  if (input.isPrimary) await clearFlag(ctx, 'contact', partyId);
  await ctx.tx.insert(contact).values({
    id,
    partyId,
    organizationId: ctx.organizationId,
    nameEncryptedId: await putPersonal(ctx, partyId, 'party.contact.name', input.name),
    emailEncryptedId:
      input.email === undefined
        ? null
        : await putPersonal(ctx, partyId, 'party.contact.email', input.email),
    phoneEncryptedId:
      input.phone === undefined
        ? null
        : await putPersonal(ctx, partyId, 'party.contact.phone', input.phone),
    title: input.title ?? null,
    purposes: input.purposes ?? [],
    isPrimary: input.isPrimary ?? false,
  });
  return id;
}

export async function insertAddress(
  ctx: ServiceContext,
  row: PartyRow,
  input: AddressInput,
): Promise<string> {
  const id = uuidv7();
  if (input.isDefault) await clearFlag(ctx, 'address', row.id, input.purpose);
  const personal = row.kind === 'person';
  await ctx.tx.insert(address).values({
    id,
    partyId: row.id,
    organizationId: ctx.organizationId,
    purpose: input.purpose,
    lines: personal ? null : input.lines,
    linesEncryptedId: personal
      ? await putPersonal(ctx, row.id, 'party.address.lines', input.lines)
      : null,
    city: input.city ?? null,
    region: input.region ?? null,
    postalCode: input.postalCode ?? null,
    country: input.country,
    isDefault: input.isDefault ?? false,
  });
  return id;
}

export async function clearFlag(
  ctx: ServiceContext,
  table: 'contact' | 'address' | 'payout',
  partyId: string,
  purpose?: string,
): Promise<void> {
  if (table === 'contact') {
    await ctx.tx.update(contact).set({ isPrimary: false }).where(eq(contact.partyId, partyId));
  } else if (table === 'address') {
    await ctx.tx
      .update(address)
      .set({ isDefault: false })
      .where(and(eq(address.partyId, partyId), eq(address.purpose, purpose as 'billing')));
  } else {
    await ctx.tx
      .update(payoutMethod)
      .set({ isDefault: false })
      .where(eq(payoutMethod.partyId, partyId));
  }
}

export async function insertTaxIdentifier(
  ctx: ServiceContext,
  row: PartyRow,
  input: TaxIdentifierInput,
): Promise<string> {
  const type = identifierType(ctx, input.type);
  const normalized = type.normalize
    ? type.normalize(input.value)
    : input.value.replace(/\s+/g, '').toUpperCase();
  const problem = type.validate?.(normalized);
  if (problem) throw new PartyIdentifierInvalid({ type: type.id, reason: problem });
  const personal = (type.personal ?? false) || row.kind === 'person';
  const unique = type.unique ?? false;
  const field = `party.taxIdentifier.${type.id}`;
  if (unique) {
    await ctx.tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        'party.taxIdentifier',
        ctx.organizationId,
        type.id,
        normalized,
      ])}, 0))`,
    );
    // The same identifier may be stored in the clear (an organization) or in the PII store (a
    // person, or a personal type): a duplicate in either place is a duplicate.
    const clash =
      (await personalClash(ctx, field, normalized)) ||
      (await ctx.tx
        .select({ id: taxIdentifier.id })
        .from(taxIdentifier)
        .where(
          and(
            eq(taxIdentifier.organizationId, ctx.organizationId),
            eq(taxIdentifier.type, type.id),
            eq(taxIdentifier.normalizedValue, normalized),
          ),
        )
        .limit(1)
        .then((r) => r.length > 0));
    if (clash) throw new PartyIdentifierDuplicate({ type: type.id });
  }
  const id = uuidv7();
  await ctx.tx.insert(taxIdentifier).values({
    id,
    partyId: row.id,
    organizationId: ctx.organizationId,
    type: type.id,
    country: input.country ?? type.country ?? null,
    value: personal ? null : normalized,
    normalizedValue: personal ? null : normalized,
    valueEncryptedId: personal
      ? await ctx.pii.put({
          subjectType: SUBJECT,
          subjectId: row.id,
          field,
          value: normalized,
          searchable: true,
        })
      : null,
    isUnique: unique,
  });
  return id;
}

async function personalClash(
  ctx: ServiceContext,
  field: string,
  normalized: string,
): Promise<boolean> {
  const refs = await ctx.pii.findBySearch(field, normalized);
  if (refs.length === 0) return false;
  const rows = await ctx.tx
    .select({ id: taxIdentifier.id })
    .from(taxIdentifier)
    .where(inArray(taxIdentifier.valueEncryptedId, [...refs]))
    .limit(1);
  return rows.length > 0;
}

export async function insertPayoutMethod(
  ctx: ServiceContext,
  partyId: string,
  input: PayoutMethodInput,
): Promise<string> {
  const type = payoutType(ctx, input.type);
  const parsed = type.details.safeParse(input.details);
  if (!parsed.success) {
    throw new PartyPayoutInvalid({
      type: type.id,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(details)'}: ${i.message}`),
    });
  }
  if (input.isDefault) await clearFlag(ctx, 'payout', partyId);
  const id = uuidv7();
  await ctx.tx.insert(payoutMethod).values({
    id,
    partyId,
    organizationId: ctx.organizationId,
    type: type.id,
    detailsEncryptedId: await putPersonal(ctx, partyId, `party.payout.${type.id}`, parsed.data),
    label: type.mask(parsed.data),
    isDefault: input.isDefault ?? false,
  });
  return id;
}
