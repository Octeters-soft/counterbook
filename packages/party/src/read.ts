// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import { asc, eq, inArray, and } from 'drizzle-orm';
import { z } from 'zod';
import { PartyNotFound } from './model.js';
import { address, contact, party, partyRole, payoutMethod, taxIdentifier } from './schema.js';

/** Merges revealed `pii` extension fields back into `customFields` for callers who may read them. */
function withCustomFieldsPrivate(
  customFields: Record<string, Record<string, unknown>>,
  refs: Record<string, Record<string, string>>,
  reveal: (ref: string | null) => unknown,
): Record<string, Record<string, unknown>> {
  const out = structuredClone(customFields);
  for (const [plugin, keys] of Object.entries(refs)) {
    for (const [key, ref] of Object.entries(keys)) (out[plugin] ??= {})[key] = reveal(ref);
  }
  return out;
}

const Personal = z.unknown().nullable();

export const PartyOutput = z.object({
  id: z.string(),
  kind: z.enum(['person', 'organization']),
  code: z.string().nullable(),
  displayName: z.string(),
  legalName: Personal,
  status: z.enum(['active', 'inactive', 'blocked']),
  notes: z.string().nullable(),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  version: z.number().int(),
  personalDataHidden: z.boolean(),
  /** The party's personal data was erased; redacted fields read `{ erased: true }`. */
  erased: z.boolean(),
  roles: z.array(z.object({ role: z.string(), terms: z.unknown(), active: z.boolean() })),
  contacts: z.array(
    z.object({
      id: z.string(),
      name: Personal,
      email: Personal,
      phone: Personal,
      title: z.string().nullable(),
      purposes: z.array(z.string()),
      isPrimary: z.boolean(),
    }),
  ),
  addresses: z.array(
    z.object({
      id: z.string(),
      purpose: z.string(),
      lines: Personal,
      city: z.string().nullable(),
      region: z.string().nullable(),
      postalCode: z.string().nullable(),
      country: z.string(),
      isDefault: z.boolean(),
    }),
  ),
  taxIdentifiers: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      country: z.string().nullable(),
      value: Personal,
      verifiedAt: z.date().nullable(),
    }),
  ),
  payoutMethods: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      label: z.string(),
      details: Personal,
      isDefault: z.boolean(),
      active: z.boolean(),
    }),
  ),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type PartyOutput = z.infer<typeof PartyOutput>;

export const PartySummary = PartyOutput.pick({
  id: true,
  kind: true,
  code: true,
  displayName: true,
  status: true,
  version: true,
}).extend({ roles: z.array(z.string()) });
export type PartySummary = z.infer<typeof PartySummary>;

export async function readParties(
  ctx: ServiceContext,
  ids: readonly string[],
): Promise<PartyOutput[]> {
  if (ids.length === 0) return [];
  const list = [...ids];
  const byParty = <T extends { partyId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.partyId, [...(m.get(r.partyId) ?? []), r]);
    return m;
  };
  const parties = await ctx.tx
    .select()
    .from(party)
    .where(and(eq(party.organizationId, ctx.organizationId), inArray(party.id, list)));
  const roles = await ctx.tx
    .select()
    .from(partyRole)
    .where(inArray(partyRole.partyId, list))
    .orderBy(asc(partyRole.role));
  const contacts = await ctx.tx
    .select()
    .from(contact)
    .where(inArray(contact.partyId, list))
    .orderBy(asc(contact.id));
  const addresses = await ctx.tx
    .select()
    .from(address)
    .where(inArray(address.partyId, list))
    .orderBy(asc(address.id));
  const identifiers = await ctx.tx
    .select()
    .from(taxIdentifier)
    .where(inArray(taxIdentifier.partyId, list))
    .orderBy(asc(taxIdentifier.id));
  const payouts = await ctx.tx
    .select()
    .from(payoutMethod)
    .where(inArray(payoutMethod.partyId, list))
    .orderBy(asc(payoutMethod.id));
  const personal = await ctx.can('party.readPersonal');
  const refs = personal
    ? [
        ...parties.map((p) => p.legalNameEncryptedId),
        ...contacts.flatMap((c) => [c.nameEncryptedId, c.emailEncryptedId, c.phoneEncryptedId]),
        ...addresses.map((a) => a.linesEncryptedId),
        ...identifiers.map((i) => i.valueEncryptedId),
        ...payouts.map((p) => p.detailsEncryptedId),
        ...parties.flatMap((p) =>
          Object.values(p.customFieldsPrivate).flatMap((refs) => Object.values(refs)),
        ),
      ].filter((r): r is string => r !== null)
    : [];
  const values = await ctx.pii.get(refs);
  const reveal = (ref: string | null, plain: unknown = null): unknown => {
    if (ref === null) return plain;
    const v = values.get(ref);
    if (!v) return null;
    return v.erased ? { erased: true } : v.value;
  };
  const rolesOf = byParty(roles);
  const contactsOf = byParty(contacts);
  const addressesOf = byParty(addresses);
  const identifiersOf = byParty(identifiers);
  const payoutsOf = byParty(payouts);
  const order = new Map(list.map((id, i) => [id, i]));
  return parties
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .map((p) => ({
      id: p.id,
      kind: p.kind,
      code: p.code,
      displayName: p.displayName,
      legalName: reveal(p.legalNameEncryptedId, p.legalName),
      status: p.status,
      notes: p.notes,
      customFields: personal
        ? withCustomFieldsPrivate(p.customFields, p.customFieldsPrivate, reveal)
        : p.customFields,
      version: p.version,
      personalDataHidden: !personal,
      erased: p.erasedAt !== null,
      roles: (rolesOf.get(p.id) ?? []).map((r) => ({
        role: r.role,
        terms: r.terms,
        active: r.active,
      })),
      contacts: (contactsOf.get(p.id) ?? []).map((c) => ({
        id: c.id,
        name: reveal(c.nameEncryptedId),
        email: reveal(c.emailEncryptedId),
        phone: reveal(c.phoneEncryptedId),
        title: c.title,
        purposes: c.purposes,
        isPrimary: c.isPrimary,
      })),
      addresses: (addressesOf.get(p.id) ?? []).map((a) => ({
        id: a.id,
        purpose: a.purpose,
        lines: reveal(a.linesEncryptedId, a.lines),
        city: a.city,
        region: a.region,
        postalCode: a.postalCode,
        country: a.country,
        isDefault: a.isDefault,
      })),
      taxIdentifiers: (identifiersOf.get(p.id) ?? []).map((i) => ({
        id: i.id,
        type: i.type,
        country: i.country,
        value: reveal(i.valueEncryptedId, i.value),
        verifiedAt: i.verifiedAt,
      })),
      payoutMethods: (payoutsOf.get(p.id) ?? []).map((m) => ({
        id: m.id,
        type: m.type,
        label: m.label,
        details: reveal(m.detailsEncryptedId),
        isDefault: m.isDefault,
        active: m.active,
      })),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    }));
}

export async function readParty(ctx: ServiceContext, id: string): Promise<PartyOutput> {
  const [found] = await readParties(ctx, [id]);
  if (!found) throw new PartyNotFound({ partyId: id });
  return found;
}
