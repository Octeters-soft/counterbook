// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { sql } from 'drizzle-orm';
import { hostPlugins } from '../src/plugins.js';
import { buildWorld } from './support/world.js';

const plugins = hostPlugins();
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: {
      basePath: '/api',
      resolveCallContext: (req) => {
        const organizationId = req.headers.get('x-org');
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId: 'clerk' }, organizationId } : null,
        );
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id?: string };

function client(organizationId: string) {
  return async (path: string, body: unknown, key?: string) => {
    const headers: Record<string, string> = { 'x-org': organizationId };
    if (key) headers['idempotency-key'] = key;
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

/**
 * Sends a mutation with an `Idempotency-Key`, then sends it again with the same key. The replay
 * must return the identical body and leave the organization's ledger transactions and outbox
 * events as they were.
 */
function sweep(organizationId: string) {
  const post = client(organizationId);
  const replayed: string[] = [];
  let n = 0;
  async function counts() {
    const rows = await t.db.execute(
      sql`SELECT
            (SELECT count(*) FROM cb_ledger.ledger_transaction
              WHERE organization_id = ${organizationId}) AS transactions,
            (SELECT count(*) FROM cb_core.event_log
              WHERE organization_id = ${organizationId}) AS events`,
    );
    return rows.rows[0];
  }
  async function twice(path: string, body: unknown): Promise<Body> {
    n += 1;
    const key = `e2e10-${String(n)}`;
    const once = await post(path, body, key);
    expect(once.status, `${path}: ${JSON.stringify(once.body)}`).toBe(200);
    const before = await counts();
    const again = await post(path, body, key);
    expect(again.status, `${path} replay`).toBe(200);
    expect(again.body, `${path} replay`).toEqual(once.body);
    expect(await counts(), `${path} replay`).toEqual(before);
    replayed.push(path);
    return once.body;
  }
  return { post, twice, replayed };
}

describe('idempotency sweep', () => {
  it('replays one mutation of every service family with the same key and changes nothing', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const { post, twice, replayed } = sweep(organizationId);

    await buildWorld(twice, post);

    // Every family was replayed.
    for (const family of [
      '/party/',
      '/item/',
      '/ledger/',
      '/accounting/journals',
      '/accounting/payments',
      '/accounting/cheques/',
      '/accounting/periods/',
      '/accounting/opening/',
      '/inventory/movements',
      '/inventory/transfers',
      '/inventory/counts',
      '/inventory/reservations',
      '/inventory/opening',
      '/budget/budgets',
      '/budget/budgets/submit',
      '/budget/budgets/revise',
      '/procurement/requisitions',
      '/procurement/orders',
      '/procurement/receipts',
      '/procurement/bills',
      '/procurement/returns',
      '/procurement/direct',
    ]) {
      expect(
        replayed.some((p) => p.startsWith(family)),
        family,
      ).toBe(true);
    }

    // A key reused with another body is refused.
    const reused = await post(
      '/party/parties',
      { kind: 'organization', displayName: 'Other' },
      'e2e10-5',
    );
    expect(reused.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('replays a contact and a booking by client id, and refuses the id with other content', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const { post } = sweep(organizationId);
    const contactBody = {
      id: '018f3b2e-7c31-7c31-8c31-7c318c3100dd',
      name: 'Harbour Events',
      email: 'h@example.com',
    };
    const contact = await post('/contacts', contactBody);
    expect(contact.status).toBe(200);
    expect((await post('/contacts', contactBody)).body).toEqual(contact.body);
    expect((await post('/contacts', { ...contactBody, name: 'Other name' })).body).toMatchObject({
      code: 'CONFLICT',
    });
    const customer = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Harbour Events',
      roles: [{ role: 'customer' }],
    });
    const bookingBody = {
      id: '018f3b2e-7c31-7c31-8c31-7c318c3100ee',
      contactId: contact.body.id,
      partyId: customer.body.id,
      title: 'Summer gala',
    };
    const booking = await post('/events-agency/bookings', bookingBody);
    expect(booking.status).toBe(200);
    expect((await post('/events-agency/bookings', bookingBody)).body).toEqual(booking.body);
    expect(
      (await post('/events-agency/bookings', { ...bookingBody, title: 'Winter gala' })).body,
    ).toMatchObject({ code: 'CONFLICT' });
  });
});
