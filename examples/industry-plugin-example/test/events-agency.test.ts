// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contribute, definePlugin, uuidv7 } from 'counterbook';
import type { CallContext } from 'counterbook';
import { accounting, coaTemplatesPoint } from 'counterbook/accounting';
import type { ChartOfAccountsTemplate } from 'counterbook/accounting';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { dummyCore } from '@counterbook-examples/dummy-core';
import { allowAllAuthorizer, createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import {
  booking as bookingTable,
  EVENT_ISSUE_PURPOSE,
  EVENT_SUPPLY_TYPE,
  eventsAgency,
  memoryTransport,
  QUOTE,
  quoteChecksPoint,
} from '../src/index.js';

// The industry plugin's own suite, in a core without the country pack.
const chart: ChartOfAccountsTemplate = {
  id: 'agency-test',
  label: 'Agency test chart',
  accounts: [
    { key: 'bank', code: '1010', name: 'Bank', type: 'asset', subtype: 'bank' },
    { key: 'ar', code: '1100', name: 'Receivables', type: 'asset', subtype: 'receivable' },
    { key: 'stock', code: '1300', name: 'Stock', type: 'asset', subtype: 'stock' },
    {
      key: 'grni',
      code: '2160',
      name: 'Goods received',
      type: 'liability',
      subtype: 'currentLiability',
    },
    {
      key: 'advance',
      code: '2300',
      name: 'Deposits received',
      type: 'liability',
      subtype: 'advance',
      partyRole: 'customer',
    },
    {
      key: 're',
      code: '3200',
      name: 'Retained earnings',
      type: 'equity',
      subtype: 'retainedEarnings',
    },
    { key: 'events', code: '4100', name: 'Event revenue', type: 'income', subtype: 'income' },
    {
      key: 'kept',
      code: '4200',
      name: 'Forfeited deposits',
      type: 'income',
      subtype: 'otherIncome',
    },
    { key: 'cost', code: '5100', name: 'Cost of events', type: 'expense', subtype: 'costOfSales' },
    { key: 'used', code: '5400', name: 'Materials used', type: 'expense', subtype: 'expense' },
  ],
  mappings: {
    'ar.default': 'ar',
    retainedEarnings: 're',
    'advance.received': 'advance',
    'events-agency.revenue': 'events',
    'events-agency.forfeitedDeposits': 'kept',
    'events-agency.costOfEvents': 'cost',
    'inventory.stock': 'stock',
    'inventory.consumption': 'used',
  },
};

const transport = memoryTransport();
const plugins = [
  dummyCore(),
  ledger(),
  party(),
  item(),
  accounting(),
  inventory(),
  eventsAgency({ holdInvoicesAbove: 1_000_000n, transport }),
  definePlugin({
    id: 'agency-test',
    version: '0.0.0',
    dependsOn: { 'events-agency': '*' },
    contributes: [
      contribute(coaTemplatesPoint, chart),
      contribute(quoteChecksPoint, {
        id: 'agency-test.large-quote',
        documentTypes: [QUOTE],
        check: (_ctx, subject) =>
          Promise.resolve(
            subject.amount > 50_000n
              ? { decision: 'hold' as const, reason: 'large_quote' }
              : { decision: 'proceed' as const },
          ),
      }),
    ],
  }),
  allowAllAuthorizer(),
] as const;
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

async function newOrg(): Promise<{
  ctx: CallContext;
  ids: Record<string, string>;
  bookingId: string;
  partyId: string;
  contactId: string;
}> {
  const ctx = testCallContext();
  const api = t.core.api;
  await api.accounting.setup(
    {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    },
    ctx,
  );
  await api.accounting.createFiscalYear(
    { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
    ctx,
  );
  const applied = await api.accounting.applyCoaTemplate({ templateId: 'agency-test' }, ctx);
  const ids: Record<string, string> = {};
  for (const a of applied.accounts) ids[a.code] = a.id;
  const contact = await api.dummy.createContact(
    { name: 'Harbour Events', email: 'h@example.com' },
    ctx,
  );
  const customer = await api.party.create(
    { kind: 'organization', displayName: 'Harbour Events', roles: [{ role: 'customer' }] },
    ctx,
  );
  const booking = await api['events-agency'].createBooking(
    { contactId: contact.id, partyId: customer.id, title: 'Summer gala' },
    ctx,
  );
  return { ctx, ids, bookingId: booking.id, partyId: customer.id, contactId: contact.id };
}

async function gl(
  ctx: CallContext,
  accountId: string | undefined,
  dimensions?: Record<string, string>,
) {
  const rows = await t.core.api.ledger.balances(
    {
      book: 'gl',
      accountPrefix: `acct:${accountId ?? ''}`,
      asset: 'USD/2',
      ...(dimensions ? { dimensions } : {}),
    },
    ctx,
  );
  return rows.reduce((sum, r) => sum + r.posted, 0n);
}

describe('events agency', () => {
  it('creates bookings that reference the dummy contact and the party by real foreign keys', async () => {
    const o = await newOrg();
    const agency = t.core.api['events-agency'];
    expect(await agency.listBookings({ contactId: o.contactId }, o.ctx)).toEqual([
      {
        id: o.bookingId,
        contactId: o.contactId,
        partyId: o.partyId,
        invoiceId: null,
        title: 'Summer gala',
        branchId: null,
      },
    ]);
    await expect(
      t.db.insert(bookingTable).values({
        id: uuidv7(),
        organizationId: o.ctx.organizationId ?? '',
        contactId: uuidv7(),
        partyId: o.partyId,
        title: 'orphan',
      }),
    ).rejects.toSatisfy((e) => (e as { cause?: { code?: string } }).cause?.code === '23503');
    await expect(
      agency.createBooking({ contactId: uuidv7(), partyId: o.partyId, title: 'x' }, o.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // A retry with the client's id returns the booking; the same id with other content conflicts.
    const id = uuidv7();
    const input = { id, contactId: o.contactId, partyId: o.partyId, title: 'Autumn fair' };
    const first = await agency.createBooking(input, o.ctx);
    expect(await agency.createBooking(input, o.ctx)).toEqual(first);
    await expect(agency.createBooking({ ...input, title: 'Other' }, o.ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await agency.listBookings({ contactId: o.contactId }, o.ctx)).toHaveLength(2);
  });

  it('invoices a booking once, and holds a large one for approval', async () => {
    const o = await newOrg();
    const agency = t.core.api['events-agency'];
    const invoice = await agency.invoiceBooking(
      { bookingId: o.bookingId, amount: 125_000n, effectiveDate: '2026-06-01' },
      o.ctx,
    );
    expect(invoice).toMatchObject({
      documentType: 'accounting.salesInvoice',
      status: 'posted',
      dimensions: { booking: o.bookingId },
      source: { type: 'events-agency.booking', id: o.bookingId },
    });
    const again = await agency.invoiceBooking(
      { bookingId: o.bookingId, amount: 125_000n, effectiveDate: '2026-06-01' },
      o.ctx,
    );
    expect(again.id).toBe(invoice.id);
    expect(await gl(o.ctx, o.ids['4100'], { booking: o.bookingId })).toBe(-125_000n);

    const big = await agency.createBooking(
      { contactId: o.contactId, partyId: o.partyId, title: 'Winter ball' },
      o.ctx,
    );
    const held = await agency.invoiceBooking(
      { bookingId: big.id, amount: 1_500_000n, effectiveDate: '2026-06-02' },
      o.ctx,
    );
    expect(held).toMatchObject({
      status: 'submitted',
      holdReason: 'events-agency.large_booking_invoice',
    });
  });

  it('keeps a forfeited deposit through its own posting rule', async () => {
    const o = await newOrg();
    const deposit = await t.core.api.accounting.createPayment(
      {
        direction: 'in',
        partyId: o.partyId,
        method: 'transfer',
        account: { code: '1010' },
        amount: 200_000n,
        postingDate: '2026-03-06',
        currency: 'USD',
        purpose: 'advance',
      },
      o.ctx,
    );
    await t.core.api.accounting.submitDocument(
      { documentType: 'accounting.receipt', id: deposit.id },
      o.ctx,
    );
    expect(await gl(o.ctx, o.ids['2300'])).toBe(-200_000n);
    await t.core.api['events-agency'].forfeitDeposit(
      { bookingId: o.bookingId, receiptId: deposit.id, amount: 50_000n, date: '2026-03-07' },
      o.ctx,
    );
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(await gl(o.ctx, o.ids['2300'])).toBe(-150_000n);
    expect(await gl(o.ctx, o.ids['4200'], { booking: o.bookingId })).toBe(-50_000n);
  });

  it('refuses a booking posting from an unlinked source and accepts an accounting document', async () => {
    const o = await newOrg();
    const lines = [
      { account: { code: '1010' }, amount: 500n, dimensions: { booking: o.bookingId } },
      { account: { code: '4100' }, amount: -500n, dimensions: { booking: o.bookingId } },
    ];
    await expect(
      t.core.api.accounting.postJournal(
        {
          reference: 'manual-1',
          postingDate: '2026-06-02',
          source: { type: 'manual', id: '1' },
          lines,
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'EVENTS_AGENCY_BOOKING_POSTING_UNLINKED' });
    const journal = await t.core.api.accounting.createJournal(
      {
        postingDate: '2026-06-02',
        currency: 'USD',
        lines: [
          { account: { code: '1010' }, debit: 500n, dimensions: { booking: o.bookingId } },
          { account: { code: '4100' }, credit: 500n, dimensions: { booking: o.bookingId } },
        ],
      },
      o.ctx,
    );
    const posted = await t.core.api.accounting.submitDocument(
      { documentType: 'accounting.journal', id: journal.id },
      o.ctx,
    );
    expect(posted.status).toBe('posted');
  });

  it('costs event supplies to the booking through the issue purpose', async () => {
    const o = await newOrg();
    const api = t.core.api;
    const each = await api.item.createUnit({ code: 'ea', name: 'Each' }, o.ctx);
    const chairs = await api.item.createItem(
      { type: EVENT_SUPPLY_TYPE, name: 'Chair covers', stockUnitId: each.id },
      o.ctx,
    );
    const store = await api.inventory.createLocation({ code: 'W', name: 'Warehouse' }, o.ctx);
    const inbound = await api.inventory.createMovement(
      {
        kind: 'receipt',
        locationId: store.id,
        postingDate: '2026-04-01',
        offsetAccount: { code: '2160' },
        lines: [{ itemId: chairs.id, quantity: '50', unitCost: '3' }],
      },
      o.ctx,
    );
    await api.inventory.postMovement({ movementId: inbound.id }, o.ctx);
    const issue = await api.inventory.createMovement(
      {
        kind: 'issue',
        purpose: EVENT_ISSUE_PURPOSE,
        locationId: store.id,
        postingDate: '2026-04-02',
        dimensions: { booking: o.bookingId },
        lines: [{ itemId: chairs.id, quantity: '20' }],
      },
      o.ctx,
    );
    await api.inventory.postMovement({ movementId: issue.id }, o.ctx);
    expect(await gl(o.ctx, o.ids['5100'], { booking: o.bookingId })).toBe(6_000n);
    expect(await gl(o.ctx, o.ids['5400'])).toBe(0n);
    expect(await gl(o.ctx, o.ids['1300'])).toBe(9_000n);
  });

  it('submits a quote, holds a large one until approved, and accepts it', async () => {
    const o = await newOrg();
    const agency = t.core.api['events-agency'];
    const id = uuidv7();
    const input = { id, bookingId: o.bookingId, amount: 60_000n, documentDate: '2026-05-01' };
    const draft = await agency.createQuote(input, o.ctx);
    expect(await agency.createQuote(input, o.ctx)).toEqual(draft);
    const held = await agency.submitQuote({ id }, o.ctx);
    expect(held).toMatchObject({
      status: 'submitted',
      holdReason: 'large_quote',
      number: 'QT-00001',
    });
    await expect(agency.acceptQuote({ id }, o.ctx)).rejects.toMatchObject({
      params: { reason: 'held' },
    });
    await agency.resumeQuote({ id, decision: 'approved' }, o.ctx);
    expect(await agency.acceptQuote({ id }, o.ctx)).toMatchObject({ status: 'accepted' });
    expect(await agency.getQuote({ id }, o.ctx)).toMatchObject({ status: 'accepted' });

    const other = await agency.createQuote(
      { bookingId: o.bookingId, amount: 90_000n, documentDate: '2026-05-02' },
      o.ctx,
    );
    await agency.submitQuote({ id: other.id }, o.ctx);
    const rejected = await agency.resumeQuote(
      { id: other.id, decision: 'rejected', reason: 'over budget' },
      o.ctx,
    );
    expect(rejected).toMatchObject({ status: 'rejected', holdReason: 'over budget' });
  });

  it('forwards events through its transport after commit, never after a rollback', async () => {
    const o = await newOrg();
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    const seen = () =>
      transport.events.filter(
        (e) =>
          e.organizationId === o.ctx.organizationId && e.type === 'events-agency.quote.submitted',
      );
    const agency = t.core.api['events-agency'];
    const quote = await agency.createQuote(
      { bookingId: o.bookingId, amount: 1_000n, documentDate: '2026-05-01' },
      o.ctx,
    );
    await agency.submitQuote({ id: quote.id }, o.ctx);
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(seen().map((e) => e.payload)).toEqual([
      { quoteId: quote.id, bookingId: o.bookingId, held: false },
    ]);
    const second = await agency.createQuote(
      { bookingId: o.bookingId, amount: 2_000n, documentDate: '2026-05-01' },
      o.ctx,
    );
    await expect(
      t.core.transaction(o.ctx, async (inner) => {
        await agency.submitQuote({ id: second.id }, inner);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(seen()).toHaveLength(1);
  });

  it('keeps contacts, bookings and quotes to their own organization', async () => {
    const mine = await newOrg();
    const theirs = await newOrg();
    const api = t.core.api;
    const agency = api['events-agency'];
    const quote = await agency.createQuote(
      { bookingId: mine.bookingId, amount: 1_000n, documentDate: '2026-05-01' },
      mine.ctx,
    );

    // Another organization cannot erase or read the contact.
    await expect(
      api.dummy.eraseContact({ id: mine.contactId, reason: 'not ours' }, theirs.ctx),
    ).rejects.toMatchObject({ code: 'DUMMY_CONTACT_NOT_FOUND' });
    expect(await api.dummy.getContact({ id: mine.contactId }, theirs.ctx)).toBeNull();

    // Nor book against it, see its bookings, or quote on them.
    await expect(
      agency.createBooking(
        { contactId: mine.contactId, partyId: theirs.partyId, title: 'x' },
        theirs.ctx,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await agency.listBookings({ contactId: mine.contactId }, theirs.ctx)).toEqual([]);
    // Nor learn that the contact has a client profile.
    expect(await agency.hasProfile({ contactId: mine.contactId }, mine.ctx)).toBe(true);
    expect(await agency.hasProfile({ contactId: mine.contactId }, theirs.ctx)).toBe(false);
    await expect(
      agency.createQuote(
        { bookingId: mine.bookingId, amount: 1_000n, documentDate: '2026-05-01' },
        theirs.ctx,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // A client id already used by another organization is a conflict, never a replay.
    await expect(
      agency.createBooking(
        {
          id: mine.bookingId,
          contactId: theirs.contactId,
          partyId: theirs.partyId,
          title: 'Summer gala',
        },
        theirs.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      agency.createQuote(
        { id: quote.id, bookingId: theirs.bookingId, amount: 1_000n, documentDate: '2026-05-01' },
        theirs.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Every quote service refuses a quote of another organization.
    await expect(agency.getQuote({ id: quote.id }, theirs.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(agency.submitQuote({ id: quote.id }, theirs.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      agency.resumeQuote({ id: quote.id, decision: 'approved' }, theirs.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(agency.acceptQuote({ id: quote.id }, theirs.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // Erasing a contact in one organization leaves the other's untouched.
    await api.dummy.eraseContact({ id: theirs.contactId, reason: 'asked' }, theirs.ctx);
    expect(await api.dummy.getContact({ id: mine.contactId }, mine.ctx)).toMatchObject({
      name: 'Harbour Events',
      email: 'h@example.com',
    });
    expect(await agency.getQuote({ id: quote.id }, mine.ctx)).toMatchObject({ status: 'draft' });
  });
});
