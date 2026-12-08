// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import type { CallContext } from 'counterbook';
import { EXAMPLESTAN_QUOTE_HOLD } from '@counterbook-examples/country-pack-example';
import {
  EVENT_ISSUE_PURPOSE,
  EVENT_SUPPLY_TYPE,
  memoryTransport,
} from '@counterbook-examples/industry-plugin-example';
import { hostPlugins } from '../src/plugins.js';

// Approvals on the industry plugin's own document, cost of stock used at an event, and events
// forwarded through a transport.
const transport = memoryTransport();
const plugins = hostPlugins({ transport });
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

async function setUp(ctx: CallContext) {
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
  const chart = await api.accounting.applyCoaTemplate({ templateId: 'examplestan-standard' }, ctx);
  const ids: Record<string, string> = {};
  for (const account of chart.accounts) ids[account.code] = account.id;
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
  return { ids, booking };
}

describe('the industry plugin: quotes, event supplies and transport', () => {
  it('holds a quote above the country pack limit until it is approved', async () => {
    const ctx = testCallContext();
    const { booking } = await setUp(ctx);
    const agency = t.core.api['events-agency'];

    const small = await agency.createQuote(
      { bookingId: booking.id, amount: 4_000_000n, documentDate: '2026-04-01' },
      ctx,
    );
    expect(small).toMatchObject({ status: 'draft', currency: 'USD', number: null });
    const sent = await agency.submitQuote({ id: small.id }, ctx);
    expect(sent).toMatchObject({ status: 'submitted', number: 'QT-00001', holdReason: null });
    expect(await agency.acceptQuote({ id: small.id }, ctx)).toMatchObject({ status: 'accepted' });

    const large = await agency.createQuote(
      { bookingId: booking.id, amount: 6_000_000n, documentDate: '2026-04-02' },
      ctx,
    );
    const held = await agency.submitQuote({ id: large.id }, ctx);
    expect(held).toMatchObject({ status: 'submitted', holdReason: EXAMPLESTAN_QUOTE_HOLD });
    await expect(agency.acceptQuote({ id: large.id }, ctx)).rejects.toMatchObject({
      code: 'EVENTS_AGENCY_QUOTE_INVALID',
      params: { reason: 'held' },
    });
    const approved = await agency.resumeQuote({ id: large.id, decision: 'approved' }, ctx);
    expect(approved.holdReason).toBeNull();
    expect(await agency.acceptQuote({ id: large.id }, ctx)).toMatchObject({ status: 'accepted' });
  });

  it('costs event supplies issued to a booking to the cost of events', async () => {
    const ctx = testCallContext();
    const { ids, booking } = await setUp(ctx);
    const api = t.core.api;
    await api.accounting.setDefaultAccount(
      { key: 'events-agency.costOfEvents', accountId: ids['5100'] ?? '' },
      ctx,
    );
    const each = await api.item.createUnit({ code: 'ea', name: 'Each' }, ctx);
    const candles = await api.item.createItem(
      { type: EVENT_SUPPLY_TYPE, name: 'Candles', stockUnitId: each.id },
      ctx,
    );
    expect(candles.tracked).toBe(true);
    const store = await api.inventory.createLocation({ code: 'W', name: 'Warehouse' }, ctx);
    const inbound = await api.inventory.createMovement(
      {
        kind: 'receipt',
        locationId: store.id,
        postingDate: '2026-04-01',
        offsetAccount: { code: '2160' },
        lines: [{ itemId: candles.id, quantity: '100', unitCost: '2' }],
      },
      ctx,
    );
    await api.inventory.postMovement({ movementId: inbound.id }, ctx);

    // Without the booking the purpose refuses the issue.
    const unbooked = await api.inventory.createMovement(
      {
        kind: 'issue',
        purpose: EVENT_ISSUE_PURPOSE,
        locationId: store.id,
        postingDate: '2026-04-05',
        lines: [{ itemId: candles.id, quantity: '30' }],
      },
      ctx,
    );
    await expect(
      api.inventory.postMovement({ movementId: unbooked.id }, ctx),
    ).rejects.toMatchObject({ params: { reason: 'dimension_required:booking' } });
    await api.inventory.cancelMovement({ movementId: unbooked.id }, ctx);

    const issue = await api.inventory.createMovement(
      {
        kind: 'issue',
        purpose: EVENT_ISSUE_PURPOSE,
        locationId: store.id,
        postingDate: '2026-04-05',
        dimensions: { booking: booking.id },
        lines: [{ itemId: candles.id, quantity: '30' }],
      },
      ctx,
    );
    await api.inventory.postMovement({ movementId: issue.id }, ctx);
    // 30 candles at 2.00 go to the cost of events, on the booking.
    const onBooking = await api.ledger.balances(
      {
        book: 'gl',
        accountPrefix: `acct:${ids['5100'] ?? ''}`,
        asset: 'USD/2',
        dimensions: { booking: booking.id },
      },
      ctx,
    );
    expect(onBooking.reduce((sum, r) => sum + r.posted, 0n)).toBe(6000n);
  });

  it('forwards an event through the transport after commit, and not after a rollback', async () => {
    const ctx = testCallContext();
    const mine = () =>
      transport.events.filter(
        (e) => e.organizationId === ctx.organizationId && e.type === 'dummy.contact.created',
      );
    const kept = await t.core.api.dummy.createContact(
      { name: 'Kept', email: 'kept@example.com' },
      ctx,
    );
    expect(mine()).toHaveLength(0);
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(mine().map((e) => e.payload)).toEqual([{ id: kept.id }]);

    await expect(
      t.core.transaction(ctx, async (inner) => {
        await t.core.api.dummy.createContact({ name: 'Gone', email: 'gone@example.com' }, inner);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    expect(mine()).toHaveLength(1);
  });
});
