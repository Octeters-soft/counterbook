// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@counterbook/core';
import { testCallContext } from '@counterbook/test-utils';
import { eq, sql } from 'drizzle-orm';
import { assertPostingRules, definePostingRule, postingRuleConflicts } from '../src/index.js';
import { journal, postedEntry, journalLine } from '../src/schema.js';
import { clerk, heldBy, lines, newOrg, postJournal, setup } from './helpers.js';
import type { T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

const transfer = (amount = 1000n) => [
  { code: '1100', dr: amount },
  { code: '3100', cr: amount },
];

async function events(organizationId: string, prefix: string) {
  const rows = await t.db.execute<{ type: string; payload: Record<string, unknown> }>(
    sql`SELECT type, payload FROM cb_core.event_log WHERE organization_id = ${organizationId} AND type LIKE ${`${prefix}%`} ORDER BY sequence_no`,
  );
  return rows.rows;
}

describe('journal lifecycle', () => {
  it('drafts without a number, numbers at submit, posts, and reverses instead of editing', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const id = uuidv7();
    const input = {
      id,
      postingDate: '2026-01-15',
      currency: 'USD',
      description: 'Owner funds the bank',
      lines: lines([
        { code: '1100', dr: 5000n, memo: 'deposit' },
        { code: '3100', cr: 5000n },
      ]),
    };
    const draft = await api.createJournal(input, org.ctx);
    expect(draft).toMatchObject({
      documentType: 'accounting.journal',
      status: 'draft',
      number: null,
      totals: { debit: 5000n, credit: 5000n },
    });
    expect(await api.createJournal(input, org.ctx)).toMatchObject({ id, status: 'draft' });
    await expect(
      api.createJournal({ ...input, description: 'other' }, org.ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const edited = await api.updateDraft(
      { documentType: 'accounting.journal', id, postingDate: '2026-01-16' },
      org.ctx,
    );
    expect(edited.postingDate).toBe('2026-01-16');

    const posted = await api.submitDocument({ documentType: 'accounting.journal', id }, org.ctx);
    expect(posted).toMatchObject({ status: 'posted', number: 'JV-FY26-00001' });
    const again = await api.submitDocument({ documentType: 'accounting.journal', id }, org.ctx);
    expect(again.number).toBe('JV-FY26-00001');
    await expect(
      api.updateDraft({ documentType: 'accounting.journal', id, description: 'x' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INVALID_STATE' });
    await expect(
      api.cancelDocument({ documentType: 'accounting.journal', id }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INVALID_STATE' });

    const tx = await t.core.api.ledger.getTransactionByReference(
      { book: 'gl', reference: `accounting:journal:${id}:post` },
      org.ctx,
    );
    expect(tx?.entries).toEqual([
      {
        account: `acct:${org.acct['1100']}`,
        asset: 'USD/2',
        amount: 5000n,
        dimensions: {},
        metadata: { line: 1, memo: 'deposit' },
      },
      {
        account: `acct:${org.acct['3100']}`,
        asset: 'USD/2',
        amount: -5000n,
        dimensions: {},
        metadata: { line: 2 },
      },
    ]);
    expect(tx?.metadata).toMatchObject({
      kind: 'journal',
      documentType: 'accounting.journal',
      documentId: id,
      number: 'JV-FY26-00001',
    });

    await expect(
      api.reverseDocument({ documentType: 'accounting.journal', id, date: '2026-01-10' }, org.ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const reversed = await api.reverseDocument({ documentType: 'accounting.journal', id }, org.ctx);
    expect(reversed).toMatchObject({ status: 'reversed', reversalDate: '2026-01-16' });
    const tb = await api.trialBalance({ asOf: '2026-12-31' }, org.ctx);
    expect(tb.rows).toEqual([]);

    expect(
      (await events(org.ctx.organizationId!, 'accounting.document.')).map((e) => e.type),
    ).toEqual([
      'accounting.document.submitted',
      'accounting.document.posted',
      'accounting.document.reversed',
    ]);
    await expect(
      t.db.update(journal).set({ description: 'tamper' }).where(eq(journal.id, id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(
      t.db.delete(journalLine).where(eq(journalLine.journalId, id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(
      t.db.delete(postedEntry).where(eq(postedEntry.documentId, id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
  });

  it('validates drafts early: balance, currency, party roles, contra accounts', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const make = (extra: Partial<Parameters<typeof api.createJournal>[0]>) =>
      api.createJournal(
        { postingDate: '2026-02-01', currency: 'USD', lines: lines(transfer()), ...extra },
        org.ctx,
      );
    await expect(
      make({
        lines: lines([
          { code: '1100', dr: 10n },
          { code: '3100', cr: 9n },
        ]),
      }),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_UNBALANCED',
      params: { debit: '10', credit: '9' },
    });
    await expect(make({ currency: 'EUR' })).rejects.toMatchObject({
      code: 'CURRENCY_NOT_SUPPORTED',
    });
    await expect(
      make({ lines: [{ account: { code: '1100' }, debit: 5n, credit: 5n }, ...lines(transfer())] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      make({
        lines: lines([
          { code: '1200', dr: 10n },
          { code: '4100', cr: 10n },
        ]),
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_REQUIRED' });
    const supplier = await t.core.api.party.create(
      { kind: 'organization', displayName: 'Vendor', roles: [{ role: 'supplier' }] },
      org.ctx,
    );
    await expect(
      make({
        lines: lines([
          { code: '1200', dr: 10n, party: supplier.id },
          { code: '4100', cr: 10n },
        ]),
      }),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_PARTY_ROLE_MISSING',
      params: { role: 'customer' },
    });
    await expect(
      make({
        lines: lines([
          { code: '1100', dr: 10n, party: supplier.id },
          { code: '4100', cr: 10n },
        ]),
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_NOT_ALLOWED' });
    const customer = await t.core.api.party.create(
      { kind: 'organization', displayName: 'Client', roles: [{ role: 'customer' }] },
      org.ctx,
    );
    await t.core.api.party.setStatus(
      { partyId: customer.id, version: customer.version, status: 'blocked' },
      org.ctx,
    );
    await expect(
      make({
        lines: lines([
          { code: '1200', dr: 10n, party: customer.id },
          { code: '4100', cr: 10n },
        ]),
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_BLOCKED' });
    await expect(
      make({
        kind: 'contra',
        lines: lines([
          { code: '1100', dr: 10n },
          { code: '3100', cr: 10n },
        ]),
      }),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_SUBTYPE_NOT_ALLOWED',
      params: { reason: 'contra' },
    });
    const contra = await postJournal(t, org.ctx, {
      kind: 'contra',
      date: '2026-02-01',
      lines: [
        { code: '1110', dr: 10n },
        { code: '1100', cr: 10n },
      ],
    });
    expect(contra).toMatchObject({ status: 'posted', number: 'CV-FY26-00001' });
    await expect(
      postJournal(t, org.ctx, { date: '2027-01-05', lines: transfer() }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PERIOD_NOT_FOUND' });
  });

  it('holds through submission checks, resumes, rejects to draft, vetoes and cancels', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const big = await postJournal(t, org.ctx, {
      date: '2026-03-03',
      lines: transfer(heldBy.amountAbove + 1n),
    });
    expect(big).toMatchObject({
      status: 'submitted',
      number: 'JV-FY26-00001',
      holdReason: 'large',
    });
    const ref = { documentType: 'accounting.journal' as const, id: big.id };
    expect((await api.submitDocument(ref, org.ctx)).status).toBe('submitted');
    const approved = await api.resumeSubmission({ ...ref, outcome: 'approved' }, org.ctx);
    expect(approved).toMatchObject({ status: 'posted', holdReason: null });
    await expect(
      t.db.execute(
        sql`UPDATE cb_accounting.journal SET status = 'draft' WHERE id = ${approved.id}`,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      const message = `${error instanceof Error ? error.message : ''} ${cause instanceof Error ? cause.message : ''}`;
      return /cannot change from posted to draft/.test(message);
    });

    const other = await postJournal(t, org.ctx, {
      date: '2026-03-04',
      lines: transfer(heldBy.amountAbove + 5n),
    });
    const rejected = await api.resumeSubmission(
      { documentType: 'accounting.journal', id: other.id, outcome: 'rejected', reason: 'too big' },
      org.ctx,
    );
    expect(rejected).toMatchObject({
      status: 'draft',
      number: 'JV-FY26-00002',
      holdReason: 'too big',
    });
    await api.updateDraft(
      { documentType: 'accounting.journal', id: other.id, lines: lines(transfer(5n)) },
      org.ctx,
    );
    const resubmitted = await api.submitDocument(
      { documentType: 'accounting.journal', id: other.id },
      org.ctx,
    );
    expect(resubmitted).toMatchObject({ status: 'posted', number: 'JV-FY26-00002' });

    const adjustment = await t.core.api.accounting.postAdjustment(
      {
        postingDate: '2026-03-05',
        currency: 'USD',
        lines: lines(transfer(heldBy.amountAbove + 1n)),
      },
      org.ctx,
    );
    expect(adjustment).toMatchObject({ status: 'posted', number: 'ADJ-FY26-00001' });

    const vetoed = await api.createJournal(
      { postingDate: '2026-03-06', currency: 'USD', description: 'VETO', lines: lines(transfer()) },
      org.ctx,
    );
    await expect(
      api.submitDocument({ documentType: 'accounting.journal', id: vetoed.id }, org.ctx),
    ).rejects.toMatchObject({ code: 'TEST_SUBMIT_VETOED' });
    const after = await api.getDocument(
      { documentType: 'accounting.journal', id: vetoed.id },
      org.ctx,
    );
    expect(after).toMatchObject({ status: 'draft', number: null });
    const cancelled = await api.cancelDocument(
      { documentType: 'accounting.journal', id: vetoed.id },
      org.ctx,
    );
    expect(cancelled.status).toBe('cancelled');
    const next = await postJournal(t, org.ctx, { date: '2026-03-07', lines: transfer() });
    expect(next.number).toBe('JV-FY26-00003');

    const types = (await events(org.ctx.organizationId!, 'accounting.document.')).map(
      (e) => e.type,
    );
    expect(types.filter((x) => x === 'accounting.document.held')).toHaveLength(3);
    expect(types).toContain('accounting.document.cancelled');
    const list = await api.listDocuments(
      { status: 'posted', documentTypes: ['accounting.journal'] },
      org.ctx,
    );
    expect(list.items.map((d) => d.number)).toEqual([
      'JV-FY26-00003',
      'JV-FY26-00002',
      'JV-FY26-00001',
    ]);
  });
});

describe('periods and guards', () => {
  it('blocks closed periods, lets permitted adjustments into soft-closed ones', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const jan = org.periods[0]!;
    const posted = await postJournal(t, org.ctx, { date: '2026-01-20', lines: transfer() });
    await api.closePeriod({ periodId: jan.id, to: 'softClosed' }, org.ctx);
    await expect(
      postJournal(t, org.ctx, { date: '2026-01-21', lines: transfer() }),
    ).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
      params: { state: 'softClosed' },
    });
    await expect(
      postJournal(t, clerk(org.ctx), { kind: 'adjustment', date: '2026-01-21', lines: transfer() }),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    const adj = await postJournal(t, org.ctx, {
      kind: 'adjustment',
      date: '2026-01-21',
      lines: transfer(7n),
    });
    expect(adj.status).toBe('posted');
    await expect(
      t.core.api.accounting.postAdjustment(
        { postingDate: '2026-01-22', currency: 'USD', lines: lines(transfer()) },
        clerk(org.ctx),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      api.reverseDocument({ documentType: 'accounting.journal', id: posted.id }, org.ctx),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    const reversed = await api.reverseDocument(
      { documentType: 'accounting.journal', id: posted.id, date: '2026-02-01' },
      org.ctx,
    );
    expect(reversed.reversalDate).toBe('2026-02-01');

    await api.closePeriod({ periodId: jan.id, to: 'hardClosed' }, org.ctx);
    await expect(
      postJournal(t, org.ctx, { kind: 'adjustment', date: '2026-01-21', lines: transfer() }),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED', params: { state: 'hardClosed' } });
    await expect(
      t.core.api.accounting.postFromSource(
        {
          source: 'accounting-test.cashSale',
          sourceId: 'late',
          payload: { amount: '5', date: '2026-01-31', site: 'north' },
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
  });

  it('applies future-date and backdating limits, with the backdate permission as override', async () => {
    const org = await newOrg(t, { maxFutureDays: 0, backdateLimitDays: 0 });
    const today = new Date().toISOString().slice(0, 10);
    await t.core.api.accounting.createFiscalYear(
      { code: 'FY27', startDate: '2027-01-01', layout: 'monthly' },
      org.ctx,
    );
    await expect(
      postJournal(t, org.ctx, { date: '2027-12-31', lines: transfer() }),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_FUTURE_DATE',
      params: { latest: today },
    });
    await expect(
      postJournal(t, clerk(org.ctx), { date: '2026-01-02', lines: transfer() }),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_BACKDATE_LIMIT' });
    expect((await postJournal(t, org.ctx, { date: '2026-01-02', lines: transfer() })).status).toBe(
      'posted',
    );
  });

  it('refuses gl writes that bypass accounting, foreign currencies and bad addresses', async () => {
    const org = await newOrg(t);
    const entries = (asset = 'USD/2', a = `acct:${org.acct['1100']}`) => [
      { account: a, asset, amount: 5n },
      { account: `acct:${org.acct['3100']}`, asset, amount: -5n },
    ];
    const post = (reference: string, e = entries()) =>
      t.core.api.ledger.post(
        { book: 'gl', reference, effectiveDate: '2026-01-05', entries: e },
        org.ctx,
      );
    await expect(post('direct')).rejects.toMatchObject({
      code: 'ACCOUNTING_GL_WRITE_OUTSIDE_ACCOUNTING',
    });
    const other = await setup({ accounting: { glWriters: 'any' } });
    try {
      const o = await newOrg(other);
      const raw = (
        reference: string,
        e: {
          account: string;
          asset: string;
          amount: bigint;
          dimensions?: Record<string, string>;
        }[],
      ) =>
        other.core.api.ledger.post(
          { book: 'gl', reference, effectiveDate: '2026-01-05', entries: e },
          o.ctx,
        );
      const ok = [
        { account: `acct:${o.acct['1100']}`, asset: 'USD/2', amount: 5n },
        { account: `acct:${o.acct['3100']}`, asset: 'USD/2', amount: -5n },
      ];
      expect((await raw('direct', ok)).book).toBe('gl');
      await expect(
        raw(
          'eur',
          ok.map((e) => ({ ...e, asset: 'EUR/2' })),
        ),
      ).rejects.toMatchObject({ code: 'CURRENCY_NOT_SUPPORTED' });
      await expect(
        raw('legacy', [ok[0]!, { account: 'revenue:events', asset: 'USD/2', amount: -5n }]),
      ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_NOT_FOUND' });
      await expect(
        raw('group', [ok[0]!, { account: `acct:${o.acct['3000']}`, asset: 'USD/2', amount: -5n }]),
      ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_IS_GROUP' });
      await expect(
        raw('party', [ok[0]!, { account: `acct:${o.acct['1200']}`, asset: 'USD/2', amount: -5n }]),
      ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_REQUIRED' });
      await expect(
        raw('dims', [{ ...ok[0]!, dimensions: { site: 'mars' } }, ok[1]!]),
      ).rejects.toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });
      await other.core.api.accounting.closePeriod(
        { periodId: o.periods[0]!.id, to: 'softClosed' },
        o.ctx,
      );
      await expect(raw('soft', ok)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      const unset = testCallContext();
      await expect(
        other.core.api.ledger.post(
          { book: 'gl', reference: 'x', effectiveDate: '2026-01-05', entries: ok },
          unset,
        ),
      ).rejects.toMatchObject({ code: 'ACCOUNTING_NOT_SET_UP' });
    } finally {
      await other.close();
    }
  });
});

describe('posting rules engine', () => {
  it('posts from a source rule, replays by reference and refuses changed content', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const payload = { amount: '1250', date: '2026-04-02', site: 'east' };
    const first = await api.postFromSource(
      { source: 'accounting-test.cashSale', sourceId: 'sale-1', payload },
      org.ctx,
    );
    expect(first).toMatchObject({
      reference: 'accounting:rule:accounting-test.cashSale:sale-1',
      postingDate: '2026-04-02',
      entries: [
        { accountId: org.acct['1110'], amount: 1250n, dimensions: { site: 'east' } },
        { accountId: org.acct['4100'], amount: -1250n, dimensions: { site: 'east' } },
      ],
    });
    const replay = await api.postFromSource(
      { source: 'accounting-test.cashSale', sourceId: 'sale-1', payload },
      org.ctx,
    );
    expect(replay?.transactionId).toBe(first?.transactionId);
    expect(replay?.postedEntryId).toBe(first?.postedEntryId);
    await expect(
      api.postFromSource(
        {
          source: 'accounting-test.cashSale',
          sourceId: 'sale-1',
          payload: { ...payload, amount: '1' },
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ALREADY_POSTED' });
    await expect(
      api.postFromSource({ source: 'nobody', sourceId: '1', payload }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_POSTING_RULE_MISSING' });
    await expect(
      api.postFromSource(
        {
          source: 'accounting-test.cashSale',
          sourceId: 'sale-2',
          payload: { ...payload, site: 'mars' },
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });

    const adhoc = {
      reference: 'customFields-1',
      postingDate: '2026-04-03',
      source: { type: 'customFields', id: '1' },
    };
    const twoLines = [
      { account: { code: '5100' }, amount: 40n },
      { account: { code: '1100' }, amount: -40n },
    ];
    const a = await api.postJournal({ ...adhoc, lines: twoLines }, org.ctx);
    const b = await api.postJournal({ ...adhoc, lines: twoLines }, org.ctx);
    expect(b.transactionId).toBe(a.transactionId);
    await expect(
      api.postJournal(
        { ...adhoc, lines: [twoLines[0]!, { ...twoLines[1]!, account: { code: '1110' } }] },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ALREADY_POSTED' });
  });

  it('runs event-driven rules in the emitting transaction', async () => {
    const org = await newOrg(t);
    const saleId = uuidv7();
    await t.core.api['accounting-test'].recordSale(
      { saleId, amount: '1001', date: '2026-05-05', site: 'south' },
      org.ctx,
    );
    const tb = await t.core.api.accounting.trialBalance({ asOf: '2026-05-31' }, org.ctx);
    expect(tb.rows.filter((r) => !r.isGroup).map((r) => [r.code, r.debit, r.credit])).toEqual([
      ['1100', 501n, 0n],
      ['1110', 500n, 0n],
      ['4100', 0n, 1001n],
    ]);
    await t.core.api['accounting-test'].recordSale(
      { saleId: uuidv7(), amount: '0', date: '2026-05-05', site: 'south' },
      org.ctx,
    );
    await expect(
      t.core.api['accounting-test'].recordSale(
        { saleId: uuidv7(), amount: '10', date: '2026-05-05', site: 'mars' },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });
    const sales = await events(org.ctx.organizationId!, 'accounting-test.');
    expect(sales).toHaveLength(2);
  });

  it('detects two rules for one source unless one replaces the other', () => {
    const build = () =>
      Promise.resolve({ postingDate: '', source: { type: '', id: '' }, lines: [] });
    const a = definePostingRule({ id: 'a', source: 'x', build });
    const b = definePostingRule({ id: 'b', source: 'x', build });
    const c = definePostingRule({ id: 'c', source: 'x', replaces: 'a', build });
    expect(postingRuleConflicts([a, b])).toEqual([{ source: 'source:x', rules: ['a', 'b'] }]);
    expect(postingRuleConflicts([a, c])).toEqual([]);
    expect(() => {
      assertPostingRules(t.core);
    }).not.toThrow();
  });
});

describe('organizations', () => {
  it('cannot read, submit or post into another organization', async () => {
    const a = await newOrg(t);
    const b = await newOrg(t);
    const doc = await postJournal(t, a.ctx, { date: '2026-06-01', lines: transfer() });
    await expect(
      t.core.api.accounting.getDocument({ documentType: 'accounting.journal', id: doc.id }, b.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.core.api.accounting.reverseDocument(
        { documentType: 'accounting.journal', id: doc.id },
        b.ctx,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.core.api.accounting.createJournal(
        {
          postingDate: '2026-06-01',
          currency: 'USD',
          lines: [
            { account: { id: a.acct['1100']! }, debit: 1n },
            { account: { id: b.acct['3100']! }, credit: 1n },
          ],
        },
        b.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ACCOUNT_NOT_FOUND' });
    expect((await t.core.api.accounting.trialBalance({ asOf: '2026-12-31' }, b.ctx)).rows).toEqual(
      [],
    );
    expect((await t.core.api.accounting.listDocuments({}, b.ctx)).items).toEqual([]);
    await expect(
      t.core.api.accounting.closePeriod({ periodId: a.periods[0]!.id, to: 'softClosed' }, b.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
