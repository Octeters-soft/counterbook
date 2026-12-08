// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { hostPlugins } from '../src/plugins.js';

// Everyone may do everything, except that only a manager may backdate stock.
const plugins = hostPlugins({
  authorize: (permission, actor) =>
    permission !== 'inventory.backdate' || (actor.type === 'user' && actor.userId === 'manager'),
});
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: {
      basePath: '/api',
      resolveCallContext: (req) => {
        const organizationId = req.headers.get('x-org');
        const userId = req.headers.get('x-user') ?? 'clerk';
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId }, organizationId } : null,
        );
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id?: string; code?: string };

function client(organizationId: string, userId = 'clerk') {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, 'x-user': userId },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

type Post = ReturnType<typeof client>;

async function ok(post: Post, path: string, body: unknown): Promise<Body> {
  const res = await post(path, body);
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

async function setUp(post: Post) {
  await ok(post, '/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  });
  await ok(post, '/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await ok(post, '/accounting/accounts/template', {
    templateId: 'examplestan-standard',
  });
  const ids: Record<string, string> = {};
  for (const account of chart.accounts as { code: string; id: string }[]) {
    ids[account.code] = account.id;
  }
  const kg = await ok(post, '/item/units', { code: 'kg', name: 'Kilogram' });
  const cement = await ok(post, '/item/items', {
    type: 'stock',
    name: 'Cement',
    stockUnitId: kg.id,
  });
  const paint = await ok(post, '/item/items', {
    type: 'stock',
    name: 'Paint',
    stockUnitId: kg.id,
    valuationMethod: 'fifo',
  });
  const store = await ok(post, '/inventory/locations', { code: 'WH', name: 'Central store' });
  const site = await ok(post, '/inventory/locations', { code: 'SITE', name: 'Site store' });
  return {
    ids,
    cement: cement.id ?? '',
    paint: paint.id ?? '',
    store: store.id ?? '',
    site: site.id ?? '',
  };
}

async function receive(
  post: Post,
  locationId: string,
  date: string,
  lines: { itemId: string; quantity: string; unitCost: string }[],
) {
  const mv = await post('/inventory/movements', {
    kind: 'receipt',
    locationId,
    postingDate: date,
    offsetAccount: { code: '2160' },
    lines,
  });
  if (mv.status !== 200) return mv;
  return post('/inventory/movements/post', { movementId: mv.body.id });
}

async function reconciled(post: Post) {
  expect(await ok(post, '/inventory/reconciliation', {})).toMatchObject({ difference: '0' });
  const valuation = await ok(post, '/inventory/valuation', {});
  for (const a of valuation.accounts as { difference: string }[]) expect(a.difference).toBe('0');
}

describe('inventory end to end', () => {
  it('moves stock through transit to a site and issues it to a booking', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const o = await setUp(post);
    // The site store has its own stock account, so the transfer passes through transit.
    await ok(post, '/inventory/stock-accounts', {
      appliesTo: 'location',
      appliesToId: o.site,
      accountId: o.ids['1620'],
    });
    const contact = await ok(post, '/contacts', { name: 'Harbour Events', email: 'h@example.com' });
    const customer = await ok(post, '/party/parties', {
      kind: 'organization',
      displayName: 'Harbour Events',
      roles: [{ role: 'customer' }],
    });
    const booking = await ok(post, '/events-agency/bookings', {
      contactId: contact.id,
      partyId: customer.id,
      title: 'Summer gala',
    });

    await receive(post, o.store, '2026-03-01', [
      { itemId: o.cement, quantity: '10', unitCost: '2' },
      { itemId: o.paint, quantity: '5', unitCost: '1' },
    ]);
    await receive(post, o.store, '2026-03-02', [
      { itemId: o.cement, quantity: '10', unitCost: '4' },
      { itemId: o.paint, quantity: '5', unitCost: '3' },
    ]);

    const transfer = await ok(post, '/inventory/transfers', {
      fromLocationId: o.store,
      toLocationId: o.site,
      postingDate: '2026-03-05',
      lines: [
        { itemId: o.cement, quantity: '8' },
        { itemId: o.paint, quantity: '7' },
      ],
    });
    const sent = await ok(post, '/inventory/transfers/dispatch', { transferId: transfer.id });
    // Cement at the average of 3.00; paint from the oldest layers: 5 × 1.00 + 2 × 3.00.
    expect(sent).toMatchObject({
      status: 'dispatched',
      lines: [
        { dispatchedValue: '2400', usesTransit: true },
        { dispatchedValue: '1100', usesTransit: true },
      ],
    });
    await reconciled(post);
    const received = await ok(post, '/inventory/transfers/receive', {
      transferId: transfer.id,
      postingDate: '2026-03-06',
    });
    expect(received.status).toBe('received');

    const issue = await ok(post, '/inventory/movements', {
      kind: 'issue',
      locationId: o.site,
      postingDate: '2026-03-07',
      dimensions: { booking: booking.id },
      lines: [
        { itemId: o.cement, quantity: '3' },
        { itemId: o.paint, quantity: '7' },
      ],
    });
    const issued = await ok(post, '/inventory/movements/post', { movementId: issue.id });
    expect(issued.lines).toMatchObject([{ value: '-900' }, { value: '-1100' }]);

    const used = await ok(post, '/inventory/consumption', {
      from: '2026-03-01',
      to: '2026-03-31',
      dimension: 'booking',
    });
    expect(used).toMatchObject([{ dimensionValue: booking.id, value: '2000' }]);
    const onHand = (await ok(post, '/inventory/on-hand', { locationId: o.site })) as unknown as {
      itemId: string;
      quantity: string;
      value: string;
    }[];
    expect(onHand).toEqual([
      expect.objectContaining({ itemId: o.cement, quantity: '5.000000', value: '1500' }),
    ]);
    await reconciled(post);
  });

  it('refuses a backdated movement, and a manager override revalues later issues', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const manager = client(organizationId, 'manager');
    const o = await setUp(post);
    await receive(post, o.store, '2026-03-01', [
      { itemId: o.cement, quantity: '10', unitCost: '1' },
    ]);
    const issue = await ok(post, '/inventory/movements', {
      kind: 'issue',
      locationId: o.store,
      postingDate: '2026-03-10',
      lines: [{ itemId: o.cement, quantity: '5' }],
    });
    const issued = await ok(post, '/inventory/movements/post', { movementId: issue.id });
    expect(issued.lines).toMatchObject([{ value: '-500' }]);

    const late = [{ itemId: o.cement, quantity: '10', unitCost: '4' }];
    const refused = await receive(post, o.store, '2026-03-05', late);
    expect(refused.body).toMatchObject({ code: 'STOCK_BACKDATED' });

    const override = await receive(manager, o.store, '2026-03-05', late);
    expect(override.status).toBe(200);
    expect(override.body).toMatchObject({ status: 'posted', backdated: true });
    // Replayed, the issue took 5 of 20 units worth 50.00: 12.50, not 5.00.
    const movements = (await ok(post, '/inventory/movements/list', {
      locationId: o.store,
    })) as unknown as {
      kind: string;
      source: { type: string } | null;
      lines: { value: string }[];
    }[];
    const revaluations = movements.filter((m) => m.kind === 'revaluation');
    expect(revaluations).toHaveLength(1);
    expect(revaluations[0]).toMatchObject({
      source: { type: 'inventory.backdate' },
      lines: [{ value: '-750' }],
    });
    expect(await ok(post, '/inventory/on-hand', { locationId: o.store })).toMatchObject([
      { quantity: '15.000000', value: '3750' },
    ]);
    const used = await ok(post, '/inventory/consumption', { from: '2026-01-01', to: '2026-12-31' });
    expect(used).toMatchObject([{ value: '500' }]);
    await reconciled(post);
  });
});
