// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { sql } from 'drizzle-orm';
import { hostPlugins } from '../src/plugins.js';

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
type Line = Record<string, unknown> & { id: string };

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

type Post = ReturnType<typeof client>;

async function ok(post: Post, path: string, body: unknown, key?: string): Promise<Body> {
  const res = await post(path, body, key);
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

function first(lines: unknown): Line {
  const row = (lines as Line[])[0];
  if (!row) throw new Error('missing line');
  return row;
}

// Values that only the two people and the contact carry. None may survive erasure anywhere.
const SUPPLIER = {
  displayName: 'S. Mensah',
  legalName: 'Samuel Kofi Mensah',
  email: 'samuel.mensah@example.test',
  phone: '+999 555 0101',
  street: '17 Lagoon Crescent',
  tin: '123456784',
  msisdn: '+9995550123',
};
const CUSTOMER = {
  displayName: 'R. Okafor',
  legalName: 'Rosemary Adaeze Okafor',
  email: 'rosemary.okafor@example.test',
  phone: '+999 555 0202',
  street: '4 Baobab Lane',
  tin: '987654326',
};
const CONTACT = {
  name: 'Ifeoma Nwosu',
  email: 'ifeoma.nwosu@example.test',
  nationalId: 'EX-424242',
};
const SECRETS = [...Object.values(SUPPLIER), ...Object.values(CUSTOMER), ...Object.values(CONTACT)];

/** Every row of every text, varchar, json and jsonb column, in every schema, that holds `needle`. */
async function leaks(needles: readonly string[]): Promise<string[]> {
  const columns = await t.db.execute(
    sql`SELECT table_schema, table_name, column_name
          FROM information_schema.columns
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
           AND table_schema NOT LIKE 'pg_temp%'
           AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`,
  );
  const found: string[] = [];
  for (const c of columns.rows as {
    table_schema: string;
    table_name: string;
    column_name: string;
  }[]) {
    const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const target = `${ident(c.table_schema)}.${ident(c.table_name)}`;
    for (const needle of needles) {
      const rows = await t.db.execute(
        sql`SELECT count(*)::int AS n FROM ${sql.raw(target)}
             WHERE ${sql.raw(ident(c.column_name))}::text ILIKE ${`%${needle}%`}`,
      );
      if ((rows.rows[0] as { n: number }).n > 0) {
        found.push(`${c.table_schema}.${c.table_name}.${c.column_name}: ${needle}`);
      }
    }
  }
  return found;
}

describe('erasure end to end', () => {
  it('erases two people and a contact still referenced by documents, and nothing leaks', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);

    // Setup: books, a chart, a store and cement.
    await ok(post, '/accounting/setup', {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
      taxProviderId: 'examplestan-sales-tax',
    });
    await ok(post, '/accounting/fiscal-years', {
      code: 'FY26',
      startDate: '2026-01-01',
      layout: 'monthly',
    });
    await ok(post, '/accounting/accounts/template', { templateId: 'examplestan-standard' });
    const bag = await ok(post, '/item/units', { code: 'bag', name: 'Bag' });
    const cement = await ok(post, '/item/items', {
      type: 'stock',
      name: 'Cement',
      stockUnitId: bag.id,
    });
    const store = await ok(post, '/inventory/locations', { code: 'W', name: 'Warehouse' });

    // 1. Two people with personal data, and a contact with the pack's national id.
    const supplierBody = {
      kind: 'person',
      displayName: SUPPLIER.displayName,
      legalName: SUPPLIER.legalName,
      roles: [{ role: 'supplier' }],
      contacts: [{ name: SUPPLIER.legalName, email: SUPPLIER.email, phone: SUPPLIER.phone }],
      addresses: [{ purpose: 'billing', lines: [SUPPLIER.street], city: 'Port', country: 'XS' }],
      taxIdentifiers: [{ type: 'examplestan-tin', value: SUPPLIER.tin }],
      payoutMethods: [
        {
          type: 'examplestan-mobile-wallet',
          details: { provider: 'expay', msisdn: SUPPLIER.msisdn },
        },
      ],
    };
    const supplier = await ok(post, '/party/parties', supplierBody, 'create-supplier');
    const customer = await ok(post, '/party/parties', {
      kind: 'person',
      displayName: CUSTOMER.displayName,
      legalName: CUSTOMER.legalName,
      roles: [{ role: 'customer' }],
      contacts: [{ name: CUSTOMER.legalName, email: CUSTOMER.email, phone: CUSTOMER.phone }],
      addresses: [{ purpose: 'billing', lines: [CUSTOMER.street], country: 'XS' }],
      taxIdentifiers: [{ type: 'examplestan-tin', value: CUSTOMER.tin }],
    });
    const contact = await ok(post, '/contacts', {
      name: CONTACT.name,
      email: CONTACT.email,
      customFields: { 'examplestan-pack': { nationalId: CONTACT.nationalId } },
    });

    // 2. Documents that reference them: an order, a stock receipt and a bill, its payment, and a
    //    sales invoice with a partial receipt.
    const draft = await ok(post, '/procurement/orders', {
      partyId: supplier.id,
      documentDate: '2026-03-01',
      lines: [
        {
          itemId: cement.id,
          quantity: '40',
          unitPrice: '500',
          locationId: store.id,
          taxCategory: 'standard',
        },
      ],
    });
    const order = await ok(post, '/procurement/orders/submit', { id: draft.id });
    const goods = await ok(post, '/procurement/receipts', {
      orderId: order.id,
      locationId: store.id,
      postingDate: '2026-03-02',
      lines: [{ orderLineId: first(order.lines).id, quantityAccepted: '40' }],
    });
    const received = await ok(post, '/procurement/receipts/post', { id: goods.id });
    const bill = await ok(post, '/procurement/bills', {
      partyId: supplier.id,
      documentDate: '2026-03-03',
      lines: [{ receiptLineId: first(received.lines).id, quantity: '40', unitPrice: '500' }],
    });
    await ok(post, '/accounting/documents/submit', {
      documentType: 'accounting.purchaseBill',
      id: bill.billId,
    });
    const payment = await ok(post, '/accounting/payments', {
      direction: 'out',
      partyId: supplier.id,
      method: 'transfer',
      account: { code: '1010' },
      amount: '10000',
      postingDate: '2026-03-10',
      currency: 'USD',
      allocations: [{ documentId: bill.billId, amount: '10000' }],
    });
    await ok(post, '/accounting/documents/submit', {
      documentType: 'accounting.payment',
      id: payment.id,
    });
    const invoice = await ok(post, '/accounting/sales-invoices', {
      partyId: customer.id,
      documentDate: '2026-03-04',
      currency: 'USD',
      lines: [{ account: { code: '4100' }, amount: '30000', taxCategory: 'standard' }],
    });
    await ok(post, '/accounting/documents/submit', {
      documentType: 'accounting.salesInvoice',
      id: invoice.id,
    });
    const receipt = await ok(post, '/accounting/payments', {
      direction: 'in',
      partyId: customer.id,
      method: 'transfer',
      account: { code: '1010' },
      amount: '12000',
      postingDate: '2026-03-12',
      currency: 'USD',
      allocations: [{ documentId: invoice.id, amount: '12000' }],
    });
    await ok(post, '/accounting/documents/submit', {
      documentType: 'accounting.receipt',
      id: receipt.id,
    });

    // 3. Snapshots of the reports and the audit trail.
    async function reports() {
      const year = { from: '2026-01-01', to: '2026-12-31' };
      return {
        trialBalance: await ok(post, '/accounting/reports/trial-balance', { asOf: '2026-12-31' }),
        receivable: await ok(post, '/accounting/reports/ageing', {
          side: 'receivable',
          asOf: '2026-06-30',
          buckets: [30, 60, 90],
        }),
        payable: await ok(post, '/accounting/reports/ageing', {
          side: 'payable',
          asOf: '2026-06-30',
          buckets: [30, 60, 90],
        }),
        supplierStatement: await ok(post, '/accounting/reports/party-statement', {
          partyId: supplier.id,
          ...year,
        }),
        customerStatement: await ok(post, '/accounting/reports/party-statement', {
          partyId: customer.id,
          ...year,
        }),
        stock: await ok(post, '/inventory/valuation', {}),
      };
    }
    // Reports may show display names, which erasure changes; everything else must match.
    const names = [
      SUPPLIER.displayName,
      CUSTOMER.displayName,
      `Erased party ${String(supplier.code)}`,
      `Erased party ${String(customer.code)}`,
    ];
    const normalized = (value: unknown) =>
      names.reduce((text, name) => text.split(name).join('<party>'), JSON.stringify(value));
    const before = normalized(await reports());
    async function auditRows() {
      const rows = await t.db.execute(
        sql`SELECT id, action, entity_type, entity_id, data FROM host_audit.audit_record
             WHERE organization_id = ${organizationId} ORDER BY id`,
      );
      return rows.rows as { id: string; action: string; entity_id: string | null }[];
    }
    const auditBefore = await auditRows();
    expect(auditBefore.map((r) => r.action)).toContain('party.create');

    // The scan does find what is still there: plain display and contact names, and the stored
    // response of the keyed creation.
    expect((await leaks([SUPPLIER.displayName, CONTACT.name])).sort()).toEqual([
      `cb_core.processed_request.response: ${SUPPLIER.displayName}`,
      `cb_dummy.contact.name: ${CONTACT.name}`,
      `cb_party.party.display_name: ${SUPPLIER.displayName}`,
    ]);

    // 4. Erase both people and the contact.
    const erasedSupplier = await ok(post, '/party/parties/erase', {
      partyId: supplier.id,
      reason: 'Subject access request 2026-117',
    });
    const erasedCustomer = await ok(post, '/party/parties/erase', {
      partyId: customer.id,
      reason: 'Subject access request 2026-118',
    });
    await ok(post, '/contacts/erase', { id: contact.id, reason: 'Contact asked to be forgotten' });

    // 5a. The reports are unchanged except the display names.
    expect(normalized(await reports())).toEqual(before);

    // 5b. Party shows the redacted markers, and the old tax id finds nobody.
    const marker = { erased: true };
    expect(erasedSupplier).toMatchObject({
      displayName: `Erased party ${String(supplier.code)}`,
      status: 'inactive',
      erased: true,
      legalName: marker,
      contacts: [{ name: marker, email: marker, phone: marker }],
      addresses: [{ lines: marker, city: 'Port' }],
      taxIdentifiers: [{ type: 'examplestan-tin', value: marker }],
      payoutMethods: [{ details: marker }],
    });
    expect(erasedCustomer).toMatchObject({ erased: true, legalName: marker });
    for (const tin of [SUPPLIER.tin, CUSTOMER.tin]) {
      const found = await post('/party/tax-identifiers/find', {
        type: 'examplestan-tin',
        value: tin,
      });
      expect(found.body).toEqual([]);
    }
    const shown = await t.core.handler(
      new Request(`http://localhost/api/contacts/${String(contact.id)}`, {
        headers: { 'x-org': organizationId },
      }),
    );
    expect(await shown.json()).toMatchObject({
      name: 'Erased contact',
      email: null,
      customFields: {},
    });

    // 5c. The leak scan: no distinctive value is left in any column of any schema.
    expect(await leaks(SECRETS)).toEqual([]);

    // 5d. Replaying the supplier's creation cannot return the erased data.
    const replay = await post('/party/parties', supplierBody, 'create-supplier');
    expect(replay.status).toBe(410);
    expect(replay.body).toMatchObject({ code: 'IDEMPOTENCY_RESPONSE_ERASED' });

    // 5e. One erasure record per subject, the event, and an append-only audit trail.
    const erasures = await t.db.execute(
      sql`SELECT subject_type, subject_id, reason FROM cb_core.personal_data_erasure
           WHERE organization_id = ${organizationId} ORDER BY subject_type, subject_id`,
    );
    expect(erasures.rows).toHaveLength(3);
    expect(new Set(erasures.rows.map((r) => (r as { subject_id: string }).subject_id))).toEqual(
      new Set([supplier.id, customer.id, contact.id]),
    );
    const events = await t.db.execute(
      sql`SELECT type, count(*)::int AS n FROM cb_core.event_log
           WHERE organization_id = ${organizationId}
             AND type IN ('party.party.erased', 'core.pii.erased')
           GROUP BY type ORDER BY type`,
    );
    expect(events.rows).toEqual([
      { type: 'core.pii.erased', n: 3 },
      { type: 'party.party.erased', n: 2 },
    ]);
    const auditAfter = await auditRows();
    expect(auditAfter.slice(0, auditBefore.length)).toEqual(auditBefore);
    expect(auditAfter.slice(auditBefore.length).map((r) => r.action)).toEqual([
      'party.erased',
      'party.erased',
      'dummy.contact.erased',
    ]);
    const tampered = await t.db
      .execute(sql`DELETE FROM host_audit.audit_record WHERE organization_id = ${organizationId}`)
      .then(
        () => 'deleted',
        (err: unknown) => String((err as { cause?: { code?: string } }).cause?.code),
      );
    expect(tampered).toBe('55000');
  });
});
