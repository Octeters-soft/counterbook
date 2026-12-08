// SPDX-License-Identifier: MIT
import { defineService } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, eq, gt, ilike, inArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddressInput,
  ContactInput,
  insertAddress,
  insertContact,
  insertParty,
  insertPayoutMethod,
  insertRole,
  insertTaxIdentifier,
  loadParty,
  parseTerms,
  PayoutMethodInput,
  RoleInput,
  storeCustomFieldsPrivate,
  SUBJECT,
  TaxIdentifierInput,
  touch,
  validate,
} from './engine.js';
import {
  identifierTypesPoint,
  partyCreated,
  partyDeleted,
  PartyErased,
  partyErased,
  PartyIdentifierTypeUnknown,
  PartyNotFound,
  PartyReferenced,
  partyRoleAdded,
  partyRoleRemoved,
  PartyRoleInUse,
  partyStatusChanged,
  partyUpdated,
  referenceChecksPoint,
} from './model.js';
import { PartyOutput, PartySummary, readParties, readParty } from './read.js';
import { address, contact, party, partyRole, payoutMethod, taxIdentifier } from './schema.js';

const Id = z.uuid();
const Version = z.number().int().min(1);
const Status = z.enum(['active', 'inactive', 'blocked']);
const Ext = z.record(z.string(), z.unknown()).optional();

const CreateInput = z.object({
  kind: z.enum(['person', 'organization']),
  displayName: z.string().trim().min(1).max(200),
  legalName: z.string().trim().min(1).max(300).optional(),
  code: z.string().trim().min(1).max(64).optional(),
  notes: z.string().max(4000).optional(),
  customFields: Ext,
  roles: z.array(RoleInput).max(20).optional(),
  contacts: z.array(ContactInput).max(50).optional(),
  addresses: z.array(AddressInput).max(20).optional(),
  taxIdentifiers: z.array(TaxIdentifierInput).max(20).optional(),
  payoutMethods: z.array(PayoutMethodInput).max(20).optional(),
});

const Ref = z.object({ partyId: Id });
const Ok = z.object({ ok: z.literal(true) });

async function referenced(ctx: ServiceContext, partyId: string, role?: string): Promise<boolean> {
  for (const check of ctx.extensions(referenceChecksPoint)) {
    if (await check.isReferenced(ctx, partyId, role)) return true;
  }
  return false;
}

async function audited(
  ctx: ServiceContext,
  action: string,
  partyId: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  await ctx.audit({
    action: `party.${action}`,
    entity: { type: 'party.party', id: partyId },
    data,
  });
}

/** An erased party takes no new personal data and cannot come back to use. */
function refuseErased(row: { id: string; erasedAt: Date | null }): void {
  if (row.erasedAt !== null) throw new PartyErased({ partyId: row.id });
}

async function childMutation(
  ctx: ServiceContext,
  partyId: string,
  action: Parameters<typeof validate>[1],
  fn: (row: Awaited<ReturnType<typeof loadParty>>) => Promise<string | undefined>,
): Promise<PartyOutput> {
  const row = await loadParty(ctx, partyId, true);
  if (action.startsWith('add') || action === 'updateContact') refuseErased(row);
  const childId = await fn(row);
  await touch(ctx, row);
  await validate(ctx, action, partyId);
  await audited(ctx, action, partyId, childId ? { childId } : {});
  await ctx.emit(partyUpdated, { partyId, fields: [action] });
  return readParty(ctx, partyId);
}

const create = defineService({
  input: CreateInput,
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const { customFields, pii } = ctx.extensionFields.parse(
      'party.party',
      input.customFields ?? {},
    );
    const id = await insertParty(ctx, { ...input, customFields, pii });
    for (const r of input.roles ?? []) await insertRole(ctx, id, r.role, r.terms);
    for (const c of input.contacts ?? []) await insertContact(ctx, id, c);
    const row = await loadParty(ctx, id);
    for (const a of input.addresses ?? []) await insertAddress(ctx, row, a);
    for (const t of input.taxIdentifiers ?? []) await insertTaxIdentifier(ctx, row, t);
    for (const p of input.payoutMethods ?? []) await insertPayoutMethod(ctx, id, p);
    await validate(ctx, 'create', id);
    await audited(ctx, 'create', id, { kind: input.kind });
    await ctx.emit(partyCreated, {
      partyId: id,
      kind: input.kind,
      roles: (input.roles ?? []).map((r) => r.role),
    });
    return readParty(ctx, id);
  },
});

const update = defineService({
  input: Ref.extend({
    version: Version,
    displayName: z.string().trim().min(1).max(200).optional(),
    legalName: z.string().trim().min(1).max(300).nullable().optional(),
    code: z.string().trim().min(1).max(64).optional(),
    notes: z.string().max(4000).nullable().optional(),
    customFields: Ext,
  }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    refuseErased(row);
    await touch(ctx, row, input.version);
    const set: Partial<typeof party.$inferInsert> = {};
    if (input.displayName !== undefined) set.displayName = input.displayName;
    if (input.code !== undefined) set.code = input.code;
    if (input.notes !== undefined) set.notes = input.notes;
    if (input.customFields !== undefined) {
      const parsed = ctx.extensionFields.parse('party.party', input.customFields);
      set.customFields = parsed.customFields;
      set.customFieldsPrivate = await storeCustomFieldsPrivate(
        ctx,
        row.id,
        parsed.pii,
        row.customFieldsPrivate,
        true,
      );
    }
    if (input.legalName !== undefined) {
      if (row.kind === 'organization') {
        set.legalName = input.legalName;
      } else if (row.legalNameEncryptedId !== null) {
        await ctx.pii.replace(row.legalNameEncryptedId, input.legalName);
      } else if (input.legalName !== null) {
        set.legalNameEncryptedId = await ctx.pii.put({
          subjectType: 'party.party',
          subjectId: row.id,
          field: 'party.legalName',
          value: input.legalName,
        });
      }
    }
    if (Object.keys(set).length) {
      await ctx.tx.update(party).set(set).where(eq(party.id, row.id));
    }
    const fields = Object.keys(input).filter((k) => k !== 'partyId' && k !== 'version');
    await validate(ctx, 'update', row.id);
    await audited(ctx, 'update', row.id, { fields });
    await ctx.emit(partyUpdated, { partyId: row.id, fields });
    return readParty(ctx, row.id);
  },
});

const setStatus = defineService({
  input: Ref.extend({ version: Version, status: Status }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    refuseErased(row);
    await touch(ctx, row, input.version);
    await ctx.tx.update(party).set({ status: input.status }).where(eq(party.id, row.id));
    await validate(ctx, 'setStatus', row.id);
    await audited(ctx, 'setStatus', row.id, { from: row.status, to: input.status });
    await ctx.emit(partyStatusChanged, { partyId: row.id, status: input.status });
    return readParty(ctx, row.id);
  },
});

const addRole = defineService({
  input: Ref.extend(RoleInput.shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    await insertRole(ctx, row.id, input.role, input.terms);
    await touch(ctx, row);
    await validate(ctx, 'addRole', row.id);
    await audited(ctx, 'addRole', row.id, { role: input.role });
    await ctx.emit(partyRoleAdded, { partyId: row.id, role: input.role });
    return readParty(ctx, row.id);
  },
});

const updateRole = defineService({
  input: Ref.extend({
    role: z.string(),
    terms: z.unknown().optional(),
    active: z.boolean().optional(),
  }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    const set: Partial<typeof partyRole.$inferInsert> = { updatedAt: sql`now()` as never };
    if (input.terms !== undefined) {
      set.terms = parseTerms(ctx, input.role, input.terms);
    }
    if (input.active !== undefined) set.active = input.active;
    const updated = await ctx.tx
      .update(partyRole)
      .set(set)
      .where(and(eq(partyRole.partyId, row.id), eq(partyRole.role, input.role)))
      .returning({ role: partyRole.role });
    if (updated.length === 0) throw new PartyNotFound({ partyId: row.id });
    await touch(ctx, row);
    await validate(ctx, 'updateRole', row.id);
    await audited(ctx, 'updateRole', row.id, { role: input.role });
    await ctx.emit(partyUpdated, { partyId: row.id, fields: [`roles.${input.role}`] });
    return readParty(ctx, row.id);
  },
});

const removeRole = defineService({
  input: Ref.extend({ role: z.string() }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    if (await referenced(ctx, row.id, input.role)) {
      throw new PartyRoleInUse({ partyId: row.id, role: input.role });
    }
    await ctx.tx
      .delete(partyRole)
      .where(and(eq(partyRole.partyId, row.id), eq(partyRole.role, input.role)));
    await touch(ctx, row);
    await validate(ctx, 'removeRole', row.id);
    await audited(ctx, 'removeRole', row.id, { role: input.role });
    await ctx.emit(partyRoleRemoved, { partyId: row.id, role: input.role });
    return readParty(ctx, row.id);
  },
});

const addContact = defineService({
  input: Ref.extend(ContactInput.shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: ({ partyId, ...c }, ctx) =>
    childMutation(ctx, partyId, 'addContact', () => insertContact(ctx, partyId, c)),
});

const updateContact = defineService({
  input: Ref.extend({ contactId: Id }).extend(ContactInput.partial().shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: ({ partyId, contactId, ...c }, ctx) =>
    childMutation(ctx, partyId, 'updateContact', async () => {
      const [row] = await ctx.tx
        .select()
        .from(contact)
        .where(and(eq(contact.id, contactId), eq(contact.partyId, partyId)));
      if (!row) throw new PartyNotFound({ partyId });
      const set: Partial<typeof contact.$inferInsert> = {};
      if (c.name !== undefined) await ctx.pii.replace(row.nameEncryptedId, c.name);
      for (const [key, ref] of [
        ['email', row.emailEncryptedId],
        ['phone', row.phoneEncryptedId],
      ] as const) {
        const value = c[key];
        if (value === undefined) continue;
        if (ref) {
          await ctx.pii.replace(ref, value);
        } else {
          set[key === 'email' ? 'emailEncryptedId' : 'phoneEncryptedId'] = await ctx.pii.put({
            subjectType: 'party.party',
            subjectId: partyId,
            field: `party.contact.${key}`,
            value,
          });
        }
      }
      if (c.title !== undefined) set.title = c.title;
      if (c.purposes !== undefined) set.purposes = c.purposes;
      if (c.isPrimary !== undefined) {
        if (c.isPrimary) {
          await ctx.tx
            .update(contact)
            .set({ isPrimary: false })
            .where(eq(contact.partyId, partyId));
        }
        set.isPrimary = c.isPrimary;
      }
      if (Object.keys(set).length) {
        await ctx.tx.update(contact).set(set).where(eq(contact.id, contactId));
      }
      return contactId;
    }),
});

const removeContact = defineService({
  input: Ref.extend({ contactId: Id }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: (input, ctx) =>
    childMutation(ctx, input.partyId, 'removeContact', async () => {
      const removed = await ctx.tx
        .delete(contact)
        .where(and(eq(contact.id, input.contactId), eq(contact.partyId, input.partyId)))
        .returning({
          nameEncryptedId: contact.nameEncryptedId,
          emailEncryptedId: contact.emailEncryptedId,
          phoneEncryptedId: contact.phoneEncryptedId,
        });
      await ctx.pii.erase(
        removed
          .flatMap((r) => [r.nameEncryptedId, r.emailEncryptedId, r.phoneEncryptedId])
          .filter((r) => r !== null),
      );
      return input.contactId;
    }),
});

const addAddress = defineService({
  input: Ref.extend(AddressInput.shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: ({ partyId, ...a }, ctx) =>
    childMutation(ctx, partyId, 'addAddress', (row) => insertAddress(ctx, row, a)),
});

const removeAddress = defineService({
  input: Ref.extend({ addressId: Id }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: (input, ctx) =>
    childMutation(ctx, input.partyId, 'removeAddress', async () => {
      const removed = await ctx.tx
        .delete(address)
        .where(and(eq(address.id, input.addressId), eq(address.partyId, input.partyId)))
        .returning({ linesEncryptedId: address.linesEncryptedId });
      await ctx.pii.erase(removed.map((r) => r.linesEncryptedId).filter((r) => r !== null));
      return input.addressId;
    }),
});

const addTaxIdentifier = defineService({
  input: Ref.extend(TaxIdentifierInput.shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: ({ partyId, ...t }, ctx) =>
    childMutation(ctx, partyId, 'addTaxIdentifier', (row) => insertTaxIdentifier(ctx, row, t)),
});

const removeTaxIdentifier = defineService({
  input: Ref.extend({ identifierId: Id }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: (input, ctx) =>
    childMutation(ctx, input.partyId, 'removeTaxIdentifier', async () => {
      const removed = await ctx.tx
        .delete(taxIdentifier)
        .where(
          and(eq(taxIdentifier.id, input.identifierId), eq(taxIdentifier.partyId, input.partyId)),
        )
        .returning({ valueEncryptedId: taxIdentifier.valueEncryptedId });
      await ctx.pii.erase(removed.map((r) => r.valueEncryptedId).filter((r) => r !== null));
      return input.identifierId;
    }),
});

const addPayoutMethod = defineService({
  input: Ref.extend(PayoutMethodInput.shape),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: ({ partyId, ...p }, ctx) =>
    childMutation(ctx, partyId, 'addPayoutMethod', () => insertPayoutMethod(ctx, partyId, p)),
});

const deactivatePayoutMethod = defineService({
  input: Ref.extend({ payoutMethodId: Id }),
  output: PartyOutput,
  permission: 'party.write',
  kind: 'mutation',
  handler: (input, ctx) =>
    childMutation(ctx, input.partyId, 'deactivatePayoutMethod', async () => {
      await ctx.tx
        .update(payoutMethod)
        .set({ active: false, isDefault: false })
        .where(
          and(eq(payoutMethod.id, input.payoutMethodId), eq(payoutMethod.partyId, input.partyId)),
        );
      return input.payoutMethodId;
    }),
});

const remove = defineService({
  input: Ref,
  output: Ok,
  permission: 'party.write',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    if (await referenced(ctx, row.id)) throw new PartyReferenced({ partyId: row.id });
    await validate(ctx, 'delete', row.id);
    await ctx.tx.delete(party).where(eq(party.id, row.id));
    // Nothing points at the party's personal data any more: erase all of it.
    await ctx.pii.eraseSubject(SUBJECT, row.id);
    await audited(ctx, 'delete', row.id, { code: row.code });
    await ctx.emit(partyDeleted, { partyId: row.id });
    return { ok: true as const };
  },
});

/**
 * Erases a party's personal data and keeps the row as a tombstone, so documents, open items and
 * ledger postings that point at it still resolve. Erasing twice is a no-op.
 */
const erasePersonalData = defineService({
  input: Ref.extend({ reason: z.string().trim().min(1).max(500) }),
  output: PartyOutput,
  permission: 'party.erase',
  kind: 'mutation',
  async handler(input, ctx) {
    const row = await loadParty(ctx, input.partyId, true);
    if (row.erasedAt !== null) return readParty(ctx, row.id);
    const fields = await ctx.pii.eraseSubject(SUBJECT, row.id, { reason: input.reason });
    const person = row.kind === 'person';
    await ctx.tx
      .update(party)
      .set({
        erasedAt: sql`now()`,
        status: 'inactive',
        // A person's name and free-text notes are personal data; an organization's name is not.
        ...(person
          ? { displayName: row.code ? `Erased party ${row.code}` : 'Erased party', notes: null }
          : {}),
        version: row.version + 1,
        updatedAt: sql`now()`,
      })
      .where(eq(party.id, row.id));
    await audited(ctx, 'erased', row.id, { reason: input.reason, fields });
    await ctx.emit(partyErased, { partyId: row.id, fields });
    return readParty(ctx, row.id);
  },
});

const get = defineService({
  input: Ref,
  output: PartyOutput,
  permission: 'party.read',
  kind: 'query',
  handler: (input, ctx) => readParty(ctx, input.partyId),
});

const getMany = defineService({
  input: z.object({ partyIds: z.array(Id).max(500) }),
  output: z.array(PartyOutput),
  permission: 'party.read',
  kind: 'query',
  handler: (input, ctx) => readParties(ctx, input.partyIds),
});

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const list = defineService({
  input: z.object({
    role: z.string().optional(),
    status: Status.optional(),
    search: z.string().trim().min(1).max(200).optional(),
    after: Id.optional(),
    limit: z.number().int().min(1).max(500).default(50),
  }),
  output: z.object({ items: z.array(PartySummary), next: z.string().nullable() }),
  permission: 'party.read',
  kind: 'query',
  async handler(input, ctx) {
    const where: (SQL | undefined)[] = [eq(party.organizationId, ctx.organizationId)];
    if (input.status) where.push(eq(party.status, input.status));
    if (input.after) where.push(gt(party.id, input.after));
    if (input.search) {
      const prefix = `${escapeLike(input.search)}%`;
      where.push(or(ilike(party.displayName, prefix), ilike(party.code, prefix)));
    }
    if (input.role) {
      where.push(
        inArray(
          party.id,
          ctx.tx
            .select({ id: partyRole.partyId })
            .from(partyRole)
            .where(
              and(eq(partyRole.organizationId, ctx.organizationId), eq(partyRole.role, input.role)),
            ),
        ),
      );
    }
    const rows = await ctx.tx
      .select({
        id: party.id,
        kind: party.kind,
        code: party.code,
        displayName: party.displayName,
        status: party.status,
        version: party.version,
      })
      .from(party)
      .where(and(...where))
      .orderBy(asc(party.id))
      .limit(input.limit + 1);
    const page = rows.slice(0, input.limit);
    const roles = page.length
      ? await ctx.tx
          .select({ partyId: partyRole.partyId, role: partyRole.role })
          .from(partyRole)
          .where(
            inArray(
              partyRole.partyId,
              page.map((r) => r.id),
            ),
          )
          .orderBy(asc(partyRole.role))
      : [];
    return {
      items: page.map((r) => ({
        ...r,
        roles: roles.filter((x) => x.partyId === r.id).map((x) => x.role),
      })),
      next: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
    };
  },
});

const findByTaxIdentifier = defineService({
  input: z.object({ type: z.string(), value: z.string().trim().min(1) }),
  output: z.array(PartySummary.pick({ id: true, code: true, displayName: true, status: true })),
  permission: 'party.read',
  kind: 'query',
  async handler(input, ctx) {
    const type = ctx.extensions(identifierTypesPoint).find((t) => t.id === input.type);
    if (!type) throw new PartyIdentifierTypeUnknown({ type: input.type });
    const normalized = type.normalize
      ? type.normalize(input.value)
      : input.value.replace(/\s+/g, '').toUpperCase();
    const refs = await ctx.pii.findBySearch(`party.taxIdentifier.${type.id}`, normalized);
    const match = or(
      eq(taxIdentifier.normalizedValue, normalized),
      refs.length ? inArray(taxIdentifier.valueEncryptedId, [...refs]) : undefined,
    );
    return ctx.tx
      .selectDistinct({
        id: party.id,
        code: party.code,
        displayName: party.displayName,
        status: party.status,
      })
      .from(taxIdentifier)
      .innerJoin(party, eq(party.id, taxIdentifier.partyId))
      .where(
        and(
          eq(taxIdentifier.organizationId, ctx.organizationId),
          eq(taxIdentifier.type, type.id),
          match,
        ),
      )
      .orderBy(asc(party.id));
  },
});

export const services = {
  create,
  update,
  setStatus,
  addRole,
  updateRole,
  removeRole,
  addContact,
  updateContact,
  removeContact,
  addAddress,
  removeAddress,
  addTaxIdentifier,
  removeTaxIdentifier,
  addPayoutMethod,
  deactivatePayoutMethod,
  delete: remove,
  erasePersonalData,
  get,
  getMany,
  list,
  findByTaxIdentifier,
};

export type PartyServices = typeof services;
