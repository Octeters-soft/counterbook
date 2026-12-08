// SPDX-License-Identifier: MIT
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountAddress } from '../src/model.js';
import { bankStatementLine, cheque, bankReconciliationMatch } from '../src/schema.js';
import { legs, setup, supplier, tradeOrg } from './helpers.js';
import type { Org, T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

const USD = 'USD';
const AMOUNT = 220_000n;

async function bankParty(org: Org) {
  return t.core.api.party.create(
    {
      kind: 'organization',
      displayName: 'Harbor Bank',
      roles: [{ role: 'bank', terms: {} }],
    },
    org.ctx,
  );
}

async function advanceCheque(
  org: Org,
  partyId: string,
  input: {
    account: { code: string };
    chequeNumber: string;
    postingDate: string;
    chequeDate?: string;
  },
) {
  return t.core.api.accounting.createPayment(
    {
      direction: 'out',
      partyId,
      method: 'cheque',
      account: input.account,
      amount: AMOUNT,
      postingDate: input.postingDate,
      currency: USD,
      purpose: 'advance',
      chequeNumber: input.chequeNumber,
      ...(input.chequeDate ? { chequeDate: input.chequeDate } : {}),
    },
    org.ctx,
  );
}

describe('bank accounts and cheques', () => {
  it('keeps an unregistered cheque on the clearing account', async () => {
    const org = await tradeOrg(t);
    const s = await supplier(t, org.ctx);
    const pay = await advanceCheque(org, s.id, {
      account: { code: '1100' },
      chequeNumber: 'CHQ1',
      postingDate: '2026-03-01',
    });
    const posted = await t.core.api.accounting.submitDocument(
      { documentType: 'accounting.payment', id: pay.id },
      org.ctx,
    );
    expect(posted).toMatchObject({ status: 'posted', chequeId: null });
    expect(
      await legs(t, org.ctx, `accounting:payment:${pay.id}:post`, {
        ChequesIssued: org.acct['2150'] ?? '',
        Advances: org.acct['1400'] ?? '',
        S: s.id,
        P: pay.id,
      }),
    ).toEqual({
      'acct:ChequesIssued': -AMOUNT,
      'acct:Advances:party:S:dr:P': AMOUNT,
    });
  });

  it('clears an issued cheque onto the bank and reverses both on a bounce', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const s = await supplier(t, org.ctx);
    const bank = await bankParty(org);
    const registered = await api.createBankAccount(
      {
        account: { code: '1100' },
        bankPartyId: bank.id,
        accountName: 'Operating',
      },
      org.ctx,
    );
    expect(registered.chequeClearing).toBe(true);
    await expect(
      api.createBankAccount(
        { account: { code: '1100' }, bankPartyId: bank.id, accountName: 'Again' },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const pay = await advanceCheque(org, s.id, {
      account: { code: '1100' },
      chequeNumber: 'CHQ2',
      postingDate: '2026-03-02',
    });
    const posted = await api.submitDocument(
      { documentType: 'accounting.payment', id: pay.id },
      org.ctx,
    );
    expect(posted.status).toBe('posted');
    const [row] = await t.db.select().from(cheque).where(eq(cheque.paymentId, pay.id));
    expect(row?.status).toBe('issued');
    const presented = await api.transitionCheque(
      { chequeId: row?.id ?? '', to: 'presented', date: '2026-03-03' },
      org.ctx,
    );
    expect(presented.status).toBe('presented');
    expect(
      await t.core.api.ledger.getTransactionByReference(
        { book: 'gl', reference: `accounting:cheque:${row?.id}:clear` },
        org.ctx,
      ),
    ).toBeNull();

    const cleared = await api.transitionCheque(
      { chequeId: row?.id ?? '', to: 'cleared', date: '2026-03-04' },
      org.ctx,
    );
    expect(cleared.status).toBe('cleared');
    expect(
      await legs(t, org.ctx, `accounting:cheque:${row?.id}:clear`, {
        Bank: org.acct['1100'] ?? '',
        ChequesIssued: org.acct['2150'] ?? '',
      }),
    ).toEqual({ 'acct:Bank': -AMOUNT, 'acct:ChequesIssued': AMOUNT });
    await expect(
      api.transitionCheque(
        { chequeId: row?.id ?? '', to: 'presented', date: '2026-03-05' },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_CHEQUE_INVALID_TRANSITION' });

    const bounced = await api.transitionCheque(
      { chequeId: row?.id ?? '', to: 'bounced', date: '2026-03-06' },
      org.ctx,
    );
    expect(bounced.status).toBe('bounced');
    const payment = await api.getDocument(
      { documentType: 'accounting.payment', id: pay.id },
      org.ctx,
    );
    expect(payment).toMatchObject({ status: 'reversed' });
    const balance = await t.core.api.ledger.getBalance(
      { book: 'gl', account: accountAddress(org.acct['1100'] ?? ''), asset: 'USD/2' },
      org.ctx,
    );
    expect(balance.posted).toBe(0n);
  });

  it('posts a post-dated cheque on its cheque date and cancels a pending one with no ledger entry', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const s = await supplier(t, org.ctx);
    const bank = await bankParty(org);
    await api.createBankAccount(
      { account: { code: '1100' }, bankPartyId: bank.id, accountName: 'Operating' },
      org.ctx,
    );
    const pay = await advanceCheque(org, s.id, {
      account: { code: '1100' },
      chequeNumber: 'CHQ3',
      postingDate: '2026-03-01',
      chequeDate: '2026-04-01',
    });
    const submitted = await api.submitDocument(
      { documentType: 'accounting.payment', id: pay.id },
      org.ctx,
    );
    expect(submitted).toMatchObject({ status: 'submitted', postingDate: '2026-03-01' });
    const [row] = await t.db.select().from(cheque).where(eq(cheque.paymentId, pay.id));
    expect(row?.status).toBe('pending');
    expect(
      await t.core.api.ledger.getTransactionByReference(
        { book: 'gl', reference: `accounting:payment:${pay.id}:post` },
        org.ctx,
      ),
    ).toBeNull();
    const resumed = await api.resumeSubmission(
      { documentType: 'accounting.payment', id: pay.id, outcome: 'approved' },
      org.ctx,
    );
    expect(resumed).toMatchObject({ status: 'submitted' });
    expect((await api.matureCheques({ asOf: '2026-03-15' }, org.ctx)).posted).toEqual([]);
    expect((await api.matureCheques({ asOf: '2026-04-01' }, org.ctx)).posted).toEqual([row?.id]);
    const tx = await t.core.api.ledger.getTransactionByReference(
      { book: 'gl', reference: `accounting:payment:${pay.id}:post` },
      org.ctx,
    );
    expect(tx?.effectiveDate).toBe('2026-04-01');
    const matured = await api.getDocument(
      { documentType: 'accounting.payment', id: pay.id },
      org.ctx,
    );
    expect(matured).toMatchObject({ status: 'posted', postingDate: '2026-03-01' });

    const later = await advanceCheque(org, s.id, {
      account: { code: '1100' },
      chequeNumber: 'CHQ4',
      postingDate: '2026-03-02',
      chequeDate: '2026-05-01',
    });
    await api.submitDocument({ documentType: 'accounting.payment', id: later.id }, org.ctx);
    const [pending] = await t.db.select().from(cheque).where(eq(cheque.paymentId, later.id));
    const cancelled = await api.transitionCheque(
      { chequeId: pending?.id ?? '', to: 'cancelled', date: '2026-03-03' },
      org.ctx,
    );
    expect(cancelled.status).toBe('cancelled');
    expect(
      await api.getDocument({ documentType: 'accounting.payment', id: later.id }, org.ctx),
    ).toMatchObject({ status: 'cancelled' });
    expect(
      await t.core.api.ledger.getTransactionByReference(
        { book: 'gl', reference: `accounting:payment:${later.id}:post` },
        org.ctx,
      ),
    ).toBeNull();
  });

  it('posts a non-clearing cheque straight to the bank', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const s = await supplier(t, org.ctx);
    const bank = await bankParty(org);
    const registered = await api.createBankAccount(
      {
        code: '1115',
        name: 'Direct bank',
        bankPartyId: bank.id,
        accountName: 'Direct',
        chequeClearing: false,
      },
      org.ctx,
    );
    const pay = await advanceCheque(org, s.id, {
      account: { code: '1115' },
      chequeNumber: 'CHQ5',
      postingDate: '2026-03-01',
    });
    await api.submitDocument({ documentType: 'accounting.payment', id: pay.id }, org.ctx);
    const balance = () =>
      t.core.api.ledger.getBalance(
        { book: 'gl', account: accountAddress(registered.accountId), asset: 'USD/2' },
        org.ctx,
      );
    expect((await balance()).posted).toBe(-AMOUNT);
    const imported = await api.importBankStatement(
      {
        bankAccountId: registered.id,
        statementRef: 'DIRECT-1',
        lines: [{ date: '2026-03-04', amount: -1n, description: 'Cheque CHQ5', reference: 'CHQ5' }],
      },
      org.ctx,
    );
    const suggestions = await api.suggestMatches({ bankAccountId: registered.id }, org.ctx);
    expect(suggestions.suggestions).toHaveLength(1);
    expect(suggestions.suggestions[0]?.amount).toBe(-1n);
    expect(suggestions.suggestions[0]?.postingSequenceNo).toMatch(/^\d+$/);
    expect(imported.imported).toBe(1);
    const [row] = await t.db.select().from(cheque).where(eq(cheque.paymentId, pay.id));
    await api.transitionCheque(
      { chequeId: row?.id ?? '', to: 'cleared', date: '2026-03-04' },
      org.ctx,
    );
    expect((await balance()).posted).toBe(-AMOUNT);
    expect(
      await t.core.api.ledger.getTransactionByReference(
        { book: 'gl', reference: `accounting:cheque:${row?.id}:clear` },
        org.ctx,
      ),
    ).toBeNull();
  });

  it('imports a statement, matches a cheque onto the bank, and freezes the reconciliation', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const s = await supplier(t, org.ctx);
    const bank = await bankParty(org);
    const registered = await api.createBankAccount(
      { account: { code: '1100' }, bankPartyId: bank.id, accountName: 'Operating' },
      org.ctx,
    );
    const pay = await advanceCheque(org, s.id, {
      account: { code: '1100' },
      chequeNumber: 'CHQ6',
      postingDate: '2026-03-10',
    });
    await api.submitDocument({ documentType: 'accounting.payment', id: pay.id }, org.ctx);
    const [row] = await t.db.select().from(cheque).where(eq(cheque.paymentId, pay.id));
    const imported = await api.importBankStatement(
      {
        bankAccountId: registered.id,
        statementRef: 'STMT-1',
        lines: [
          {
            date: '2026-03-12',
            amount: -AMOUNT,
            description: 'Cheque CHQ6',
            reference: 'CHQ6',
            externalId: 'line-1',
          },
          {
            date: '2026-03-12',
            amount: -500n,
            description: 'Bank charge',
            externalId: 'line-2',
          },
        ],
      },
      org.ctx,
    );
    expect(imported).toMatchObject({ imported: 2, skipped: 0 });
    const again = await api.importBankStatement(
      {
        bankAccountId: registered.id,
        statementRef: 'STMT-1',
        lines: [
          {
            date: '2026-03-12',
            amount: -AMOUNT,
            description: 'Cheque CHQ6',
            reference: 'CHQ6',
            externalId: 'line-1',
          },
          {
            date: '2026-03-12',
            amount: -500n,
            description: 'Bank charge',
          },
        ],
      },
      org.ctx,
    );
    expect(again).toMatchObject({ id: imported.id, imported: 0, skipped: 2 });

    const clearing = await t.core.api.ledger.listPostings(
      { book: 'gl', account: accountAddress(org.acct['2150'] ?? ''), limit: 20 },
      org.ctx,
    );
    const paymentLeg = clearing.items.find((p) => p.amount === -AMOUNT);
    expect(paymentLeg).toBeDefined();
    await expect(
      api.finalizeReconciliation(
        { bankAccountId: registered.id, asOf: '2026-03-31', statementBalance: 0n },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_RECONCILIATION_MISMATCH' });

    const lines = await t.db
      .select()
      .from(bankStatementLine)
      .where(eq(bankStatementLine.statementId, imported.id));
    const chequeLine = lines.find((l) => l.externalId === 'line-1');
    const chargeLine = lines.find((l) => l.externalId === 'line-2');
    const matched = await api.match(
      {
        statementLineId: chequeLine?.id ?? '',
        postingSequenceNo: paymentLeg?.seq ?? '0',
        amount: -AMOUNT,
      },
      org.ctx,
    );
    expect(matched.status).toBe('matched');
    const [after] = await t.db
      .select()
      .from(cheque)
      .where(eq(cheque.id, row?.id ?? ''));
    expect(after?.status).toBe('cleared');
    const bankPostings = await t.core.api.ledger.listPostings(
      { book: 'gl', account: accountAddress(org.acct['1100'] ?? ''), limit: 20 },
      org.ctx,
    );
    const bankLeg = bankPostings.items.find((p) => p.amount === -AMOUNT);
    const [pair] = await t.db
      .select()
      .from(bankReconciliationMatch)
      .where(
        and(
          eq(bankReconciliationMatch.organizationId, org.ctx.organizationId ?? ''),
          eq(bankReconciliationMatch.statementLineId, chequeLine?.id ?? ''),
        ),
      );
    expect(pair?.postingSequenceNo.toString()).toBe(bankLeg?.seq);

    const fromLine = { lineId: chargeLine?.id ?? '', account: { code: '5100' } };
    const charge = await api.createFromStatementLine(fromLine, org.ctx);
    expect(charge.postingSequenceNo).toMatch(/^\d+$/);
    // One journal per line: a retry returns it.
    expect(await api.createFromStatementLine(fromLine, org.ctx)).toEqual(charge);
    const book = await t.core.api.ledger.getBalance(
      { book: 'gl', account: accountAddress(org.acct['1100'] ?? ''), asset: 'USD/2' },
      org.ctx,
    );
    const done = await api.finalizeReconciliation(
      { bankAccountId: registered.id, asOf: '2026-03-31', statementBalance: book.posted },
      org.ctx,
    );
    expect(done.statementBalance).toBe(book.posted);
    await expect(
      api.unmatch(
        { statementLineId: chequeLine?.id ?? '', postingSequenceNo: bankLeg?.seq ?? '0' },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_RECONCILIATION_MISMATCH' });
    expect(await api.listStatementParsers({}, org.ctx)).toEqual({ parsers: [] });
  });
});
