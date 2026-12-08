// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCallContext } from '@counterbook/test-utils';
import { newOrg, postJournal, setup } from './helpers.js';
import type { T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

describe('chart of accounts', () => {
  it('applies a contributed template once, with its mappings, and replays it', async () => {
    const org = await newOrg(t);
    const tree = await t.core.api.accounting.listAccounts({}, org.ctx);
    expect(tree.map((a) => `${'  '.repeat(a.depth - 1)}${a.code}`).slice(0, 7)).toEqual([
      '1000',
      '  1100',
      '  1110',
      '  1200',
      '  1500',
      '  1510',
      '2000',
    ]);
    const ar = tree.find((a) => a.code === '1200');
    expect(ar).toMatchObject({
      subtype: 'receivable',
      partyRole: 'customer',
      cashFlowCategory: 'operating',
      templateKey: 'ar',
    });
    expect(tree.find((a) => a.code === '1100')?.cashFlowCategory).toBe('cash');
    expect(tree.find((a) => a.code === '1000')).toMatchObject({
      isGroup: true,
      cashFlowCategory: null,
    });

    const replay = await t.core.api.accounting.applyCoaTemplate(
      { templateId: 'test-coa' },
      org.ctx,
    );
    expect(replay.accounts).toHaveLength(tree.length);
    expect(replay.mappings.map((m) => m.key).sort()).toEqual([
      'ap.default',
      'ar.default',
      'retainedEarnings',
      'test.revenue',
    ]);
    const mappings = await t.core.api.accounting.listDefaultAccounts({}, org.ctx);
    expect(mappings.keys.find((k) => k.key === 'retainedEarnings')).toMatchObject({
      required: true,
      mapped: true,
    });
    expect(mappings.keys.find((k) => k.key === 'rounding')?.mapped).toBe(false);
    await expect(
      t.core.api.accounting.applyCoaTemplate({ templateId: 'nope' }, org.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const templates = await t.core.api.accounting.listCoaTemplates({}, org.ctx);
    expect(templates).toContainEqual({ id: 'test-coa', label: 'Test chart', accounts: 20 });
  });

  it('validates types, subtypes, parents, party roles and unique subtypes', async () => {
    const org = await newOrg(t);
    const create = (input: Parameters<typeof t.core.api.accounting.createAccount>[0]) =>
      t.core.api.accounting.createAccount(input, org.ctx);
    await expect(
      create({ code: '1300', name: 'Wrong', type: 'liability', subtype: 'bank' }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_SUBTYPE_NOT_ALLOWED', params: { reason: 'type' } });
    await expect(create({ code: '1300', name: 'Leaf', type: 'asset' })).rejects.toMatchObject({
      params: { reason: 'required' },
    });
    await expect(
      create({ code: '1300', name: 'X', type: 'asset', subtype: 'cash', parentCode: '1100' }),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_ACCOUNT_PARENT_INVALID',
      params: { reason: 'not_group' },
    });
    await expect(
      create({
        code: '1300',
        name: 'X',
        type: 'liability',
        subtype: 'currentLiability',
        parentCode: '1000',
      }),
    ).rejects.toMatchObject({ params: { reason: 'type_mismatch' } });
    await expect(
      create({ code: '1300', name: 'X', type: 'asset', subtype: 'advance', parentCode: '1000' }),
    ).rejects.toMatchObject({ params: { reason: 'party_role_required' } });
    await expect(
      create({ code: '1300', name: 'X', type: 'asset', subtype: 'cash', partyRole: 'customer' }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_NOT_ALLOWED' });
    await expect(
      create({ code: '1300', name: 'X', type: 'asset', subtype: 'advance', partyRole: 'alien' }),
    ).rejects.toMatchObject({ code: 'PARTY_ROLE_UNKNOWN' });
    await expect(
      create({ code: '3300', name: 'More RE', type: 'equity', subtype: 'retainedEarnings' }),
    ).rejects.toMatchObject({ params: { reason: 'unique' } });
    await expect(
      create({ code: '1100', name: 'Dup', type: 'asset', subtype: 'cash' }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });

    const adv = await create({
      code: '1300',
      name: 'Advances paid',
      type: 'asset',
      subtype: 'advance',
      partyRole: 'supplier',
      parentCode: '1000',
    });
    expect(adv).toMatchObject({ partyRole: 'supplier', depth: 2, parentId: org.acct['1000'] });
    const deferred = await create({
      code: '2600',
      name: 'Deferred',
      type: 'liability',
      subtype: 'testDeferred',
    });
    expect(deferred.cashFlowCategory).toBe('operating');

    let parent = org.acct['1000']!;
    for (let i = 0; i < 9; i++) {
      const g = await create({
        code: `19${i}`,
        name: `Level ${i + 2}`,
        type: 'asset',
        isGroup: true,
        parentId: parent,
      });
      parent = g.id;
    }
    await expect(
      create({ code: '1999', name: 'Too deep', type: 'asset', subtype: 'cash', parentId: parent }),
    ).rejects.toMatchObject({ params: { reason: 'too_deep' } });
    await expect(
      t.core.api.accounting.updateAccount(
        { accountId: org.acct['1000']!, parentId: parent },
        org.ctx,
      ),
    ).rejects.toMatchObject({ params: { reason: 'cycle' } });
  });

  it('freezes type, subtype and party role once posted; allows rename, recode, move, deactivate', async () => {
    const org = await newOrg(t);
    const rent = org.acct['5100']!;
    await t.core.api.accounting.updateAccount(
      { accountId: rent, subtype: 'otherExpense' },
      org.ctx,
    );
    await postJournal(t, org.ctx, {
      date: '2026-01-05',
      lines: [
        { code: '5100', dr: 500n },
        { code: '1100', cr: 500n },
      ],
    });
    await expect(
      t.core.api.accounting.updateAccount({ accountId: rent, subtype: 'expense' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_IN_USE', params: { field: 'subtype' } });
    await expect(
      t.core.api.accounting.updateAccount({ accountId: rent, isGroup: true }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_IN_USE' });
    const group = await t.core.api.accounting.createAccount(
      { code: '5900', name: 'Premises', type: 'expense', isGroup: true, parentCode: '5000' },
      org.ctx,
    );
    const moved = await t.core.api.accounting.updateAccount(
      { accountId: rent, code: '5910', name: 'Office rent', parentId: group.id },
      org.ctx,
    );
    expect(moved).toMatchObject({ code: '5910', name: 'Office rent', depth: 3 });
    await t.core.api.accounting.deactivateAccount({ accountId: rent }, org.ctx);
    await expect(
      postJournal(t, org.ctx, {
        date: '2026-01-06',
        lines: [
          { code: '5910', dr: 1n },
          { code: '1100', cr: 1n },
        ],
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_INACTIVE' });
    await expect(
      postJournal(t, org.ctx, {
        date: '2026-01-06',
        lines: [
          { code: '5000', dr: 1n },
          { code: '1100', cr: 1n },
        ],
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_IS_GROUP' });
  });

  it('maps keys to accounts by subtype, narrowed by a dimension, and sets party defaults', async () => {
    const org = await newOrg(t);
    await expect(
      t.core.api.accounting.setDefaultAccount(
        { key: 'unknown.key', accountId: org.acct['4100']! },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_MAPPING_KEY_UNKNOWN' });
    await expect(
      t.core.api.accounting.setDefaultAccount(
        { key: 'test.revenue', accountId: org.acct['5100']! },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_SUBTYPE_NOT_ALLOWED' });
    const north = await t.core.api.accounting.createAccount(
      { code: '4110', name: 'Sales north', type: 'income', subtype: 'income', parentCode: '4000' },
      org.ctx,
    );
    await t.core.api.accounting.setDefaultAccount(
      { key: 'test.revenue', accountId: north.id, dimensions: { site: 'north' } },
      org.ctx,
    );
    await t.core.api.accounting.postFromSource(
      {
        source: 'accounting-test.cashSale',
        sourceId: 's1',
        payload: { amount: '700', date: '2026-02-01', site: 'north' },
      },
      org.ctx,
    );
    await t.core.api.accounting.postFromSource(
      {
        source: 'accounting-test.cashSale',
        sourceId: 's2',
        payload: { amount: '300', date: '2026-02-01', site: 'south' },
      },
      org.ctx,
    );
    const tb = await t.core.api.accounting.trialBalance({ asOf: '2026-02-28' }, org.ctx);
    expect(tb.rows.filter((r) => !r.isGroup).map((r) => [r.code, r.balance])).toEqual([
      ['1110', 1000n],
      ['4100', 300n],
      ['4110', 700n],
    ]);

    const p = await t.core.api.party.create(
      { kind: 'organization', displayName: 'Buyer', roles: [{ role: 'customer' }] },
      org.ctx,
    );
    const special = await t.core.api.accounting.createAccount(
      {
        code: '1210',
        name: 'Key accounts',
        type: 'asset',
        subtype: 'receivable',
        parentCode: '1000',
      },
      org.ctx,
    );
    await expect(
      t.core.api.accounting.setPartyDefaultAccount(
        { partyId: p.id, role: 'supplier', accountId: special.id },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_NOT_ALLOWED' });
    await t.core.api.accounting.setPartyDefaultAccount(
      { partyId: p.id, role: 'customer', accountId: special.id },
      org.ctx,
    );
    const posted = await t.core.api.accounting.postJournal(
      {
        reference: 'party-default',
        postingDate: '2026-02-02',
        source: { type: 'test', id: '1' },
        lines: [
          { account: { mapping: 'ar.default' }, amount: 250n, party: { id: p.id } },
          { account: { code: '4100' }, amount: -250n },
        ],
      },
      org.ctx,
    );
    expect(posted.entries[0]).toMatchObject({
      account: `acct:${special.id}:party:${p.id}`,
      accountId: special.id,
      partyId: p.id,
    });
    await expect(t.core.api.party.delete({ partyId: p.id }, org.ctx)).rejects.toMatchObject({
      code: 'PARTY_REFERENCED',
    });
  });
});

describe('dimensions', () => {
  it('registers data dimensions next to code ones and validates values and account rules', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    await expect(
      api.defineDimension({ key: 'site', label: 'Site' }, org.ctx),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_KEY_TAKEN',
    });
    await api.defineDimension({ key: 'project', label: 'Project' }, org.ctx);
    await expect(
      api.upsertDimensionValue({ key: 'costCenter', code: 'x', label: 'X' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_DIMENSION_UNKNOWN' });
    await api.upsertDimensionValue({ key: 'project', code: 'P1', label: 'Tower' }, org.ctx);
    await api.upsertDimensionValue({ key: 'project', code: 'P2', label: 'Bridge' }, org.ctx);
    await api.upsertDimensionValue(
      { key: 'project', code: 'P2a', label: 'Bridge phase A', parentCode: 'P2' },
      org.ctx,
    );
    await expect(
      api.upsertDimensionValue(
        { key: 'project', code: 'P3', label: 'X', parentCode: 'P9' },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });
    expect((await api.listDimensions({}, org.ctx)).map((d) => `${d.key}:${d.source}`)).toEqual([
      'project:data',
      'site:code',
    ]);
    expect(await api.listDimensionValues({ key: 'project', search: 'bridge' }, org.ctx)).toEqual([
      { value: 'P2', label: 'Bridge' },
      { value: 'P2a', label: 'Bridge phase A' },
    ]);
    expect((await api.listDimensionValues({ key: 'site' }, org.ctx)).length).toBe(3);

    expect(
      await api.validateDimensions(
        { dimensions: { project: 'P9', site: 'west', color: 'red' } },
        org.ctx,
      ),
    ).toEqual({
      valid: false,
      problems: [
        { code: 'invalid', key: 'project', values: ['P9'] },
        { code: 'invalid', key: 'site', values: ['west'] },
        { code: 'unknown', key: 'color' },
      ],
    });

    await api.setAccountDimensionRequirement(
      { accountId: org.acct['5000']!, key: 'project', mode: 'required' },
      org.ctx,
    );
    await api.setAccountDimensionRequirement(
      { accountId: org.acct['1100']!, key: 'project', mode: 'forbidden' },
      org.ctx,
    );
    const expense = (dimensions?: Record<string, string>, bankDims?: Record<string, string>) =>
      postJournal(t, org.ctx, {
        date: '2026-03-01',
        lines: [
          { code: '5200', dr: 900n, ...(dimensions ? { dimensions } : {}) },
          { code: '1100', cr: 900n, ...(bankDims ? { dimensions: bankDims } : {}) },
        ],
      });
    await expect(expense()).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_REQUIRED',
      params: { key: 'project', accountId: org.acct['5200'] },
    });
    await expect(expense({ project: 'P1' }, { project: 'P1' })).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_FORBIDDEN',
    });
    await expect(expense({ project: 'P7' })).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_VALUE_INVALID',
    });
    await expect(expense({ project: 'P1', mood: 'calm' })).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_UNKNOWN',
    });
    const ok = await expense({ project: 'P2a' }, { site: 'north' });
    expect(ok.status).toBe('posted');

    await api.upsertDimensionValue(
      { key: 'project', code: 'P1', label: 'Tower', active: false },
      org.ctx,
    );
    await expect(expense({ project: 'P1' })).rejects.toMatchObject({
      code: 'ACCOUNTING_DIMENSION_VALUE_INVALID',
    });
    await api.setAccountDimensionRequirement(
      { accountId: org.acct['5000']!, key: 'project', mode: null },
      org.ctx,
    );
    expect((await expense()).status).toBe('posted');
  });

  it('keeps organizations apart', async () => {
    const a = await newOrg(t);
    const b = testCallContext();
    await expect(t.core.api.accounting.listAccounts({}, b)).resolves.toEqual([]);
    await expect(
      t.core.api.accounting.getAccount({ accountId: a.acct['1100']! }, b),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_NOT_FOUND' });
  });
});
