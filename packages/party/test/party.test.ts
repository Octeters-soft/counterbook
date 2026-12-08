// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contribute, defineError, definePlugin, extensionField } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { and, eq, sql } from 'drizzle-orm';
import { personalDataErasure, personalData } from '@counterbook/core/schema';
import { z } from 'zod';
import {
  identifierTypesPoint,
  party,
  payoutMethodTypesPoint,
  referenceChecksPoint,
  rolesPoint,
  validatorsPoint,
} from '../src/index.js';
import {
  address,
  contact,
  party as partyTable,
  payoutMethod,
  taxIdentifier,
} from '../src/schema.js';

const NeedsTaxId = defineError<{ partyId: string }>('TEST_SUPPLIER_NEEDS_TAX_ID', { status: 422 });
const referencedParties = new Set<string>();

function checksum(value: string): string | undefined {
  if (!/^\d{9}$/.test(value)) return 'must be 9 digits';
  const sum = value
    .slice(0, 8)
    .split('')
    .reduce((s, d) => s + Number(d), 0);
  return sum % 10 === Number(value[8]) ? undefined : 'checksum mismatch';
}

const plugins = [
  party(),
  definePlugin({
    id: 'party-test',
    version: '0.0.0',
    dependsOn: { party: '*' },
    extensionFields: [
      extensionField({ entity: 'party.party', key: 'tier', schema: z.string().optional() }),
      extensionField({
        entity: 'party.party',
        key: 'passport',
        schema: z.string().optional(),
        pii: true,
      }),
    ],
    contributes: [
      contribute(identifierTypesPoint, {
        id: 'vat',
        country: 'XS',
        unique: true,
        validate: checksum,
      }),
      contribute(identifierTypesPoint, { id: 'nid', country: 'XS', unique: true, personal: true }),
      contribute(identifierTypesPoint, { id: 'other' }),
      contribute(payoutMethodTypesPoint, {
        id: 'bank-account',
        details: z.object({ bank: z.string(), account: z.string().regex(/^\d{6,20}$/) }).strict(),
        mask: (d) =>
          `${(d as { bank: string }).bank} ••••${(d as { account: string }).account.slice(-4)}`,
      }),
      contribute(rolesPoint, {
        id: 'venue',
        terms: z.object({ capacity: z.number().int() }).strict(),
      }),
      contribute(validatorsPoint, {
        id: 'supplier-tax-id',
        check: (_ctx, { party: p }) =>
          p.roles.some((r) => r.role === 'supplier') &&
          p.kind === 'organization' &&
          !p.taxIdentifierTypes.includes('vat')
            ? Promise.reject(new NeedsTaxId({ partyId: p.id }))
            : Promise.resolve(),
      }),
      contribute(referenceChecksPoint, {
        id: 'test-refs',
        isReferenced: (_ctx, partyId, role) =>
          Promise.resolve(
            referencedParties.has(partyId) && (role === undefined || role === 'customer'),
          ),
      }),
    ],
  }),
  testAuthorizer(
    (permission, actor) =>
      !(permission === 'party.readPersonal' && actor.type === 'user' && actor.userId === 'clerk'),
  ),
];

let t: TestCore<typeof plugins>;
beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

const clerk = (ctx: CallContext): CallContext => ({
  ...ctx,
  actor: { type: 'user', userId: 'clerk' },
});

describe('party', () => {
  it('creates an organization with roles, contacts, addresses, identifiers and payout methods', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'Acme Trading',
        legalName: 'Acme Trading LLC',
        roles: [
          { role: 'customer', terms: { paymentTermsDays: 30, creditLimit: '500000' } },
          { role: 'supplier' },
        ],
        contacts: [
          { name: 'Rina Das', email: 'rina@acme.test', phone: '+100200300', isPrimary: true },
        ],
        addresses: [
          {
            purpose: 'billing',
            lines: ['1 Main St'],
            city: 'Port',
            country: 'XS',
            isDefault: true,
          },
        ],
        taxIdentifiers: [{ type: 'vat', value: '1234 5678 6' }],
        payoutMethods: [
          { type: 'bank-account', details: { bank: 'XB', account: '00112233' }, isDefault: true },
        ],
      },
      ctx,
    );
    expect(p).toMatchObject({
      code: 'P-00001',
      displayName: 'Acme Trading',
      legalName: 'Acme Trading LLC',
      status: 'active',
      version: 1,
      personalDataHidden: false,
      roles: [
        { role: 'customer', terms: { paymentTermsDays: 30, creditLimit: '500000' }, active: true },
        { role: 'supplier', terms: { paymentTermsDays: 0 }, active: true },
      ],
      contacts: [
        { name: 'Rina Das', email: 'rina@acme.test', phone: '+100200300', isPrimary: true },
      ],
      addresses: [{ lines: ['1 Main St'], city: 'Port', country: 'XS', isDefault: true }],
      taxIdentifiers: [{ type: 'vat', country: 'XS', value: '123456786' }],
      payoutMethods: [
        {
          type: 'bank-account',
          label: 'XB ••••2233',
          details: { bank: 'XB', account: '00112233' },
        },
      ],
    });
    const second = await t.core.api.party.create(
      { kind: 'organization', displayName: 'Beta' },
      ctx,
    );
    expect(second.code).toBe('P-00002');
  });

  it('keeps personal data out of party tables and hides it without party.readPersonal', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      {
        kind: 'person',
        displayName: 'J. Doe',
        legalName: 'Jane Doe',
        roles: [{ role: 'employee', terms: { employeeNumber: 'E-7' } }],
        contacts: [{ name: 'Jane Doe', email: 'jane@doe.test' }],
        addresses: [{ purpose: 'registered', lines: ['9 Hidden Lane'], country: 'XS' }],
        taxIdentifiers: [{ type: 'other', value: 'abc-1' }],
        payoutMethods: [{ type: 'bank-account', details: { bank: 'XB', account: '99887766' } }],
      },
      ctx,
    );
    const [row] = await t.db.select().from(partyTable).where(eq(partyTable.id, p.id));
    expect(row).toMatchObject({ displayName: 'J. Doe', legalName: null });
    expect(row?.legalNameEncryptedId).toBeTruthy();
    const stored = JSON.stringify([
      row,
      await t.db.select().from(contact).where(eq(contact.partyId, p.id)),
      await t.db.select().from(address).where(eq(address.partyId, p.id)),
      await t.db.select().from(taxIdentifier).where(eq(taxIdentifier.partyId, p.id)),
      await t.db.select().from(payoutMethod).where(eq(payoutMethod.partyId, p.id)),
    ]);
    for (const secret of ['Jane Doe', 'jane@doe.test', 'Hidden Lane', 'ABC-1', '99887766']) {
      expect(stored).not.toContain(secret);
    }
    expect(p).toMatchObject({ legalName: 'Jane Doe', taxIdentifiers: [{ value: 'ABC-1' }] });

    const hidden = await t.core.api.party.get({ partyId: p.id }, clerk(ctx));
    expect(hidden).toMatchObject({
      personalDataHidden: true,
      legalName: null,
      contacts: [{ name: null, email: null }],
      addresses: [{ lines: null, country: 'XS' }],
      taxIdentifiers: [{ value: null }],
      payoutMethods: [{ label: 'XB ••••7766', details: null }],
    });
  });

  it('validates role terms, identifiers and payout details', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create({ kind: 'organization', displayName: 'Gamma' }, ctx);
    await expect(
      t.core.api.party.addRole(
        { partyId: p.id, role: 'customer', terms: { paymentTermsDays: -1 } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_ROLE_TERMS_INVALID' });
    await expect(
      t.core.api.party.addRole({ partyId: p.id, role: 'pirate' }, ctx),
    ).rejects.toMatchObject({
      code: 'PARTY_ROLE_UNKNOWN',
    });
    const venue = await t.core.api.party.addRole(
      { partyId: p.id, role: 'venue', terms: { capacity: 300 } },
      ctx,
    );
    expect(venue.roles).toEqual([{ role: 'venue', terms: { capacity: 300 }, active: true }]);
    await expect(
      t.core.api.party.addTaxIdentifier({ partyId: p.id, type: 'vat', value: '123456789' }, ctx),
    ).rejects.toMatchObject({
      code: 'PARTY_IDENTIFIER_INVALID',
      params: { reason: 'checksum mismatch' },
    });
    await expect(
      t.core.api.party.addTaxIdentifier({ partyId: p.id, type: 'ssn', value: '1' }, ctx),
    ).rejects.toMatchObject({ code: 'PARTY_IDENTIFIER_TYPE_UNKNOWN' });
    await expect(
      t.core.api.party.addPayoutMethod(
        { partyId: p.id, type: 'bank-account', details: { bank: 'X', account: '12' } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_PAYOUT_INVALID' });
  });

  it('enforces unique identifiers per organization, for plain and personal values', async () => {
    const ctx = testCallContext();
    const a = await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'A',
        taxIdentifiers: [{ type: 'vat', value: '111111118' }],
      },
      ctx,
    );
    await expect(
      t.core.api.party.create(
        {
          kind: 'organization',
          displayName: 'B',
          taxIdentifiers: [{ type: 'vat', value: '111 111 118' }],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_IDENTIFIER_DUPLICATE' });
    const elsewhere = testCallContext();
    await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'B',
        taxIdentifiers: [{ type: 'vat', value: '111111118' }],
      },
      elsewhere,
    );

    const person = await t.core.api.party.create(
      { kind: 'person', displayName: 'P1', taxIdentifiers: [{ type: 'nid', value: 'n-77' }] },
      ctx,
    );
    await expect(
      t.core.api.party.create(
        { kind: 'person', displayName: 'P2', taxIdentifiers: [{ type: 'nid', value: 'N-77' }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_IDENTIFIER_DUPLICATE' });

    expect(
      await t.core.api.party.findByTaxIdentifier({ type: 'vat', value: '111111118' }, ctx),
    ).toEqual([expect.objectContaining({ id: a.id })]);
    expect(
      await t.core.api.party.findByTaxIdentifier({ type: 'nid', value: ' n-77' }, ctx),
    ).toEqual([expect.objectContaining({ id: person.id })]);
  });

  it('runs validators and reference checks', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.api.party.create(
        { kind: 'organization', displayName: 'S', roles: [{ role: 'supplier' }] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'TEST_SUPPLIER_NEEDS_TAX_ID' });
    const c = await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'Ref',
        roles: [{ role: 'customer' }, { role: 'venue', terms: { capacity: 1 } }],
      },
      ctx,
    );
    referencedParties.add(c.id);
    await expect(
      t.core.api.party.removeRole({ partyId: c.id, role: 'customer' }, ctx),
    ).rejects.toMatchObject({
      code: 'PARTY_ROLE_IN_USE',
    });
    const after = await t.core.api.party.removeRole({ partyId: c.id, role: 'venue' }, ctx);
    expect(after.roles.map((r) => r.role)).toEqual(['customer']);
    await expect(t.core.api.party.delete({ partyId: c.id }, ctx)).rejects.toMatchObject({
      code: 'PARTY_REFERENCED',
    });
    referencedParties.delete(c.id);
    await t.core.api.party.delete({ partyId: c.id }, ctx);
    await expect(t.core.api.party.get({ partyId: c.id }, ctx)).rejects.toMatchObject({
      code: 'PARTY_NOT_FOUND',
    });
  });

  it('uses optimistic concurrency and updates personal fields in place', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      { kind: 'person', displayName: 'K', legalName: 'Kim Old', contacts: [{ name: 'Kim Old' }] },
      ctx,
    );
    const updated = await t.core.api.party.update(
      { partyId: p.id, version: 1, legalName: 'Kim New', displayName: 'Kim' },
      ctx,
    );
    expect(updated).toMatchObject({ version: 2, displayName: 'Kim', legalName: 'Kim New' });
    await expect(
      t.core.api.party.update({ partyId: p.id, version: 1, displayName: 'Stale' }, ctx),
    ).rejects.toMatchObject({ code: 'PARTY_VERSION_CONFLICT' });
    const contactId = updated.contacts[0]?.id ?? '';
    const withEmail = await t.core.api.party.updateContact(
      { partyId: p.id, contactId, name: 'Kim New', email: 'kim@new.test' },
      ctx,
    );
    expect(withEmail.contacts).toMatchObject([{ name: 'Kim New', email: 'kim@new.test' }]);
    const blocked = await t.core.api.party.setStatus(
      { partyId: p.id, version: withEmail.version, status: 'blocked' },
      ctx,
    );
    expect(blocked.status).toBe('blocked');
  });

  it('lists by role and prefix with cursor pagination, per organization', async () => {
    const ctx = testCallContext();
    for (const name of ['Delta', 'Dune', 'Echo', 'Dorado']) {
      await t.core.api.party.create(
        { kind: 'organization', displayName: name, roles: [{ role: 'customer' }] },
        ctx,
      );
    }
    await t.core.api.party.create({ kind: 'organization', displayName: 'Dingo' }, ctx);
    const first = await t.core.api.party.list({ role: 'customer', search: 'd', limit: 2 }, ctx);
    expect(first.items.map((i) => i.displayName)).toEqual(['Delta', 'Dune']);
    expect(first.items[0]?.roles).toEqual(['customer']);
    const second = await t.core.api.party.list(
      { role: 'customer', search: 'd', limit: 2, after: first.next ?? undefined },
      ctx,
    );
    expect(second.items.map((i) => i.displayName)).toEqual(['Dorado']);
    expect(second.next).toBeNull();
    expect((await t.core.api.party.list({ search: 'd' }, testCallContext())).items).toEqual([]);
    const other = testCallContext();
    await expect(
      t.core.api.party.get({ partyId: first.items[0]?.id ?? '' }, other),
    ).rejects.toMatchObject({
      code: 'PARTY_NOT_FOUND',
    });
  });

  it('skips codes taken by hand when numbering', async () => {
    const ctx = testCallContext();
    await t.core.api.party.create({ kind: 'organization', displayName: 'M', code: 'P-00001' }, ctx);
    const auto = await t.core.api.party.create({ kind: 'organization', displayName: 'A' }, ctx);
    expect(auto.code).toBe('P-00002');
  });

  it('treats an identifier as a duplicate across persons and organizations', async () => {
    const ctx = testCallContext();
    await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'O',
        taxIdentifiers: [{ type: 'vat', value: '222222226' }],
      },
      ctx,
    );
    await expect(
      t.core.api.party.create(
        {
          kind: 'person',
          displayName: 'P',
          taxIdentifiers: [{ type: 'vat', value: '222 222 226' }],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_IDENTIFIER_DUPLICATE' });
    await t.core.api.party.create(
      { kind: 'person', displayName: 'Q', taxIdentifiers: [{ type: 'vat', value: '333333334' }] },
      ctx,
    );
    await expect(
      t.core.api.party.create(
        {
          kind: 'organization',
          displayName: 'R',
          taxIdentifiers: [{ type: 'vat', value: '333333334' }],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PARTY_IDENTIFIER_DUPLICATE' });
  });

  it('stores pii extension fields in the PII store and erases them when dropped or removed', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      {
        kind: 'person',
        displayName: 'Ext',
        legalName: 'Ext Person',
        customFields: { 'party-test': { tier: 'gold', passport: 'X123' } },
        contacts: [{ name: 'Self', email: 'self@customFields.test' }],
      },
      ctx,
    );
    expect(p.customFields).toEqual({ 'party-test': { tier: 'gold', passport: 'X123' } });
    const [row] = await t.db.select().from(partyTable).where(eq(partyTable.id, p.id));
    expect(row?.customFields).toEqual({ 'party-test': { tier: 'gold' } });
    const ref = row?.customFieldsPrivate['party-test']?.passport;
    expect(ref).toEqual(expect.any(String));
    const hidden = await t.core.api.party.get({ partyId: p.id }, clerk(ctx));
    expect(hidden.customFields).toEqual({ 'party-test': { tier: 'gold' } });

    const erased = async (id: string) =>
      (await t.db.select().from(personalData).where(eq(personalData.id, id)))[0]?.erasedAt !== null;
    const updated = await t.core.api.party.update(
      { partyId: p.id, version: p.version, customFields: { 'party-test': { tier: 'silver' } } },
      ctx,
    );
    expect(updated.customFields).toEqual({ 'party-test': { tier: 'silver' } });
    expect(await erased(ref ?? '')).toBe(true);

    const contactId = p.contacts[0]?.id ?? '';
    const [contactRow] = await t.db.select().from(contact).where(eq(contact.id, contactId));
    await t.core.api.party.removeContact({ partyId: p.id, contactId }, ctx);
    expect(await erased(contactRow?.nameEncryptedId ?? '')).toBe(true);

    await t.core.api.party.delete({ partyId: p.id }, ctx);
    const left = await t.db
      .select()
      .from(personalData)
      .where(and(eq(personalData.subjectType, 'party.party'), eq(personalData.subjectId, p.id)));
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((v) => v.erasedAt !== null && v.encryptedValue === null)).toBe(true);
  });

  it('erases a referenced person and keeps the row as a tombstone', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      {
        kind: 'person',
        displayName: 'Sam Lee',
        legalName: 'Samuel Lee',
        notes: 'Prefers calls after six',
        customFields: { 'party-test': { tier: 'gold', passport: 'X1234567' } },
        roles: [{ role: 'customer' }],
        contacts: [{ name: 'Samuel Lee', email: 'sam@lee.test' }],
        addresses: [{ purpose: 'billing', lines: ['4 Quiet Rd'], country: 'XS' }],
        taxIdentifiers: [{ type: 'nid', value: 'NID-55' }],
        payoutMethods: [{ type: 'bank-account', details: { bank: 'XB', account: '55443322' } }],
      },
      ctx,
    );
    referencedParties.add(p.id);
    await expect(t.core.api.party.delete({ partyId: p.id }, ctx)).rejects.toMatchObject({
      code: 'PARTY_REFERENCED',
    });

    const out = await t.core.api.party.erasePersonalData(
      { partyId: p.id, reason: 'subject request' },
      ctx,
    );
    const marker = { erased: true };
    expect(out).toMatchObject({
      id: p.id,
      code: p.code,
      displayName: `Erased party ${p.code ?? ''}`,
      status: 'inactive',
      notes: null,
      erased: true,
      legalName: marker,
      customFields: { 'party-test': { tier: 'gold', passport: marker } },
      roles: [{ role: 'customer' }],
      contacts: [{ name: marker, email: marker, phone: null }],
      addresses: [{ lines: marker, country: 'XS' }],
      taxIdentifiers: [{ type: 'nid', value: marker }],
      payoutMethods: [{ details: marker }],
    });
    const values = await t.db
      .select()
      .from(personalData)
      .where(and(eq(personalData.subjectType, 'party.party'), eq(personalData.subjectId, p.id)));
    expect(values).toHaveLength(7);
    expect(values.every((v) => v.erasedAt !== null && v.encryptedValue === null)).toBe(true);
    const [row] = await t.db.select().from(partyTable).where(eq(partyTable.id, p.id));
    expect(JSON.stringify(row)).not.toMatch(/Sam|calls after six/);

    const [erasure] = await t.db
      .select()
      .from(personalDataErasure)
      .where(eq(personalDataErasure.subjectId, p.id));
    expect(erasure).toMatchObject({
      subjectType: 'party.party',
      reason: 'subject request',
      erasedFields: 7,
    });
    const events = await t.db.execute(
      sql`SELECT type, payload FROM oc_core.event_log
          WHERE organization_id = ${ctx.organizationId ?? ''} AND type = 'party.party.erased'`,
    );
    expect(events.rows).toEqual([
      { type: 'party.party.erased', payload: { partyId: p.id, fields: 7 } },
    ]);

    // Erasing again changes nothing; the tombstone takes no new personal data and stays inactive.
    const again = await t.core.api.party.erasePersonalData({ partyId: p.id, reason: 'again' }, ctx);
    expect(again.version).toBe(out.version);
    const refused = { code: 'PARTY_ERASED' };
    await expect(
      t.core.api.party.update({ partyId: p.id, version: out.version, legalName: 'Sam' }, ctx),
    ).rejects.toMatchObject(refused);
    await expect(
      t.core.api.party.setStatus({ partyId: p.id, version: out.version, status: 'active' }, ctx),
    ).rejects.toMatchObject(refused);
    await expect(
      t.core.api.party.addContact({ partyId: p.id, name: 'Sam' }, ctx),
    ).rejects.toMatchObject(refused);
    referencedParties.delete(p.id);
  });

  it('keeps an organization name on erasure and erases its contacts', async () => {
    const ctx = testCallContext();
    const p = await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'Gamma Works',
        legalName: 'Gamma Works Ltd',
        contacts: [{ name: 'Ola Nordmann', email: 'ola@gamma.test' }],
      },
      ctx,
    );
    // Another organization cannot erase it, or even see it.
    await expect(
      t.core.api.party.erasePersonalData({ partyId: p.id, reason: 'not ours' }, testCallContext()),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
    const out = await t.core.api.party.erasePersonalData(
      { partyId: p.id, reason: 'contact left' },
      ctx,
    );
    expect(out).toMatchObject({
      displayName: 'Gamma Works',
      legalName: 'Gamma Works Ltd',
      erased: true,
      status: 'inactive',
      contacts: [{ name: { erased: true }, email: { erased: true } }],
    });
  });
});
