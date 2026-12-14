// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, systemActor, testOrganizationId } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { headerIdentity, USER_HEADER } from 'counterbook/platform/dev';
import { hostPluginsWithPlatform } from '../src/plugins.js';

// Approvals in the host app, over HTTP: approval rules on real document families, and personal
// data encrypted at rest.
const identity = headerIdentity();
const plugins = hostPluginsWithPlatform(identity);
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id: string };

function client(organizationId: string, userId: string) {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [USER_HEADER]: userId,
          'x-counterbook-organization': organizationId,
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

/** An organization with accounting set up, a clerk (cleo) and a controller (carl). */
async function organization() {
  const organizationId = testOrganizationId();
  await t.core.api.platform.createOrganization(
    { ownerUserId: 'olga' },
    { actor: systemActor('sign-up'), organizationId },
  );
  const as = (userId: string) => {
    const call = client(organizationId, userId);
    return async (path: string, body: unknown, status = 200) => {
      const r = await call(path, body);
      expect(r.status, `${userId} ${path}: ${JSON.stringify(r.body)}`).toBe(status);
      return r.body;
    };
  };
  const olga = as('olga');
  await olga('/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  });
  await olga('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  await olga('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  for (const userId of ['cleo', 'carl']) await olga('/platform/members', { userId });
  const clerk = await olga('/platform/roles', {
    key: 'clerk',
    name: 'Clerk',
    permissions: ['accounting.*', 'events-agency.*', 'platform.scope.read'],
  });
  const controller = await olga('/platform/roles', {
    key: 'controller',
    name: 'Controller',
    permissions: ['accounting.read'],
  });
  await olga('/platform/grants', { userId: 'cleo', roleId: clerk.id });
  await olga('/platform/grants', { userId: 'carl', roleId: controller.id });
  const journal = async (
    who: (p: string, b: unknown, s?: number) => Promise<Body>,
    amount: string,
  ) =>
    who('/accounting/journals', {
      postingDate: '2026-03-10',
      currency: 'USD',
      lines: [
        { account: { code: '5300' }, debit: amount },
        { account: { code: '1010' }, credit: amount },
      ],
    });
  return { organizationId, as, olga, cleo: as('cleo'), carl: as('carl'), journal };
}

describe('approvals on real documents', () => {
  it('holds a large journal for the controller and posts it when approved', async () => {
    const o = await organization();
    await o.olga('/platform/approval-rules', {
      documentType: 'accounting.journal',
      name: 'Large journals',
      priority: 10,
      condition: { amountGte: '1000.00' },
      stages: [{ steps: [{ approvers: [{ role: 'controller' }] }] }],
    });

    const small = await o.journal(o.cleo, '10000');
    const posted = await o.cleo('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: small.id,
    });
    expect(posted.status).toBe('posted');

    const large = await o.journal(o.cleo, '500000');
    const held = await o.cleo('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: large.id,
    });
    expect(held).toMatchObject({ status: 'submitted' });
    expect(String(held.holdReason)).toMatch(/^approval:/);

    // Not even the owner can release it by hand while the request is open.
    const manual = await client(o.organizationId, 'olga')('/accounting/documents/resume', {
      documentType: 'accounting.journal',
      id: large.id,
      outcome: 'approved',
    });
    expect(manual).toMatchObject({ status: 409, body: { code: 'APPROVAL_PENDING' } });
    expect(await o.cleo('/platform/approvals/mine', {})).toEqual([]);

    const [task] = (await o.carl('/platform/approvals/mine', {})) as unknown as Body[];
    expect(task).toMatchObject({ documentType: 'accounting.journal', documentId: large.id });
    const decided = await o.carl('/platform/approvals/decide', {
      taskId: task?.id,
      decision: 'approve',
      comment: 'Checked the lease',
    });
    expect(decided.status).toBe('approved');
    const after = await o.cleo('/accounting/documents/get', {
      documentType: 'accounting.journal',
      id: large.id,
    });
    expect(after).toMatchObject({ status: 'posted', holdReason: null });

    const detail = await o.cleo('/platform/approvals/get', {
      documentType: 'accounting.journal',
      documentId: large.id,
    });
    expect((detail.history as { kind: string }[]).map((a) => a.kind)).toEqual([
      'submit',
      'stageActivated',
      'taskAssigned',
      'approve',
      'approved',
    ]);
  });

  it('uses a condition the country pack contributes', async () => {
    const o = await organization();
    await o.olga('/platform/approval-rules', {
      documentType: 'accounting.journal',
      name: 'Weekend postings',
      priority: 5,
      condition: { predicate: 'examplestan.weekendPosting' },
      stages: [{ steps: [{ approvers: [{ role: 'controller' }] }] }],
    });
    const weekday = await o.journal(o.cleo, '100');
    expect(
      await o.cleo('/accounting/documents/submit', {
        documentType: 'accounting.journal',
        id: weekday.id,
      }),
    ).toMatchObject({ status: 'posted' });
    const friday = await o.cleo('/accounting/journals', {
      postingDate: '2026-03-13',
      currency: 'USD',
      lines: [
        { account: { code: '5300' }, debit: '100' },
        { account: { code: '1010' }, credit: '100' },
      ],
    });
    expect(
      await o.cleo('/accounting/documents/submit', {
        documentType: 'accounting.journal',
        id: friday.id,
      }),
    ).toMatchObject({ status: 'submitted' });
  });

  it('cancels the request with the held journal, and a rejection sends it back to draft', async () => {
    const o = await organization();
    await o.olga('/platform/approval-rules', {
      documentType: 'accounting.journal',
      name: 'Every journal',
      priority: 1,
      stages: [{ steps: [{ approvers: [{ user: 'carl' }] }] }],
    });
    const first = await o.journal(o.cleo, '100');
    await o.cleo('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: first.id,
    });
    await o.cleo('/accounting/documents/cancel', {
      documentType: 'accounting.journal',
      id: first.id,
    });
    const cancelled = await o.cleo('/platform/approvals/get', {
      documentType: 'accounting.journal',
      documentId: first.id,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(await o.carl('/platform/approvals/mine', {})).toEqual([]);

    const second = await o.journal(o.cleo, '100');
    await o.cleo('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: second.id,
    });
    const [task] = (await o.carl('/platform/approvals/mine', {})) as unknown as Body[];
    await o.carl('/platform/approvals/decide', {
      taskId: task?.id,
      decision: 'reject',
      comment: 'Wrong account',
    });
    const back = await o.cleo('/accounting/documents/get', {
      documentType: 'accounting.journal',
      id: second.id,
    });
    expect(back).toMatchObject({ status: 'draft', holdReason: 'Wrong account' });
  });

  it('lets the events agency hook its quotes in: one approval covers the pack’s hold too', async () => {
    const o = await organization();
    await o.olga('/platform/approval-rules', {
      documentType: 'events-agency.quote',
      name: 'Quotes',
      priority: 1,
      stages: [{ steps: [{ approvers: [{ user: 'carl' }] }] }],
    });
    const contact = await o.olga('/contacts', { name: 'Gala Co', email: 'g@example.com' });
    const customer = await o.olga('/party/parties', {
      kind: 'organization',
      displayName: 'Gala Co',
      roles: [{ role: 'customer' }],
    });
    const branch = await o.olga('/platform/scopes', { type: 'branch', code: 'N', name: 'North' });
    const booking = await o.cleo('/events-agency/bookings', {
      contactId: contact.id,
      partyId: customer.id,
      title: 'Gala',
      branchId: branch.id,
    });
    // Above the country pack's quote limit, so the pack holds it as well.
    const quote = await o.cleo('/events-agency/quotes', {
      bookingId: booking.id,
      amount: '6000000',
      documentDate: '2026-03-10',
    });
    const submitted = await o.cleo('/events-agency/quotes/submit', { id: quote.id });
    expect(submitted.holdReason).not.toBeNull();
    await o.cleo('/events-agency/quotes/accept', { id: quote.id }, 409);
    const [task] = (await o.carl('/platform/approvals/mine', {})) as unknown as Body[];
    await o.carl('/platform/approvals/decide', { taskId: task?.id, decision: 'approve' });
    const accepted = await o.cleo('/events-agency/quotes/accept', { id: quote.id });
    expect(accepted.status).toBe('accepted');
  });

  it('puts budgets, stock movements and requisitions under approval', async () => {
    const o = await organization();
    for (const documentType of ['budget.budget', 'inventory.receipt', 'procurement.requisition']) {
      await o.olga('/platform/approval-rules', {
        documentType,
        name: documentType,
        priority: 1,
        stages: [{ steps: [{ approvers: [{ user: 'carl' }] }] }],
      });
    }
    const decideOnly = async (decision: 'approve' | 'reject', comment?: string) => {
      const mine = (await o.carl('/platform/approvals/mine', {})) as unknown as Body[];
      expect(mine).toHaveLength(1);
      return o.carl('/platform/approvals/decide', {
        taskId: mine[0]?.id,
        decision,
        ...(comment ? { comment } : {}),
      });
    };
    const accounts = (await o.olga('/accounting/accounts/list', {})) as unknown as {
      code: string;
      id: string;
    }[];
    const account = (code: string) => accounts.find((a) => a.code === code)?.id;

    // A budget: held at submission, and only the approval releases it.
    const plan = await o.olga('/budget/budgets', {
      code: 'OPS',
      name: 'Operations',
      from: '2026-01-01',
      to: '2026-12-31',
      policy: { requisition: 'warn', order: 'warn', actual: 'warn' },
      lines: [{ accountId: account('5400'), amount: '100000' }],
    });
    expect(await o.olga('/budget/budgets/submit', { id: plan.id })).toMatchObject({
      status: 'submitted',
      holdReason: expect.stringMatching(/^approval:/) as unknown,
    });
    const manual = await client(o.organizationId, 'olga')('/budget/budgets/resume', {
      id: plan.id,
      decision: 'approved',
    });
    expect(manual).toMatchObject({ status: 409, body: { code: 'APPROVAL_PENDING' } });
    await decideOnly('approve');
    expect(await o.olga('/budget/budgets/get', { id: plan.id })).toMatchObject({
      status: 'approved',
    });

    // A stock receipt: the movement posts when approved.
    const kg = await o.olga('/item/units', { code: 'kg', name: 'Kilogram' });
    const cement = await o.olga('/item/items', {
      type: 'stock',
      name: 'Cement',
      stockUnitId: kg.id,
    });
    const store = await o.olga('/inventory/locations', { code: 'WH', name: 'Central store' });
    const receipt = await o.olga('/inventory/movements', {
      kind: 'receipt',
      locationId: store.id,
      postingDate: '2026-03-10',
      offsetAccount: { code: '2160' },
      lines: [{ itemId: cement.id, quantity: '10', unitCost: '500' }],
    });
    expect(await o.olga('/inventory/movements/post', { movementId: receipt.id })).toMatchObject({
      status: 'submitted',
    });
    await decideOnly('approve');
    expect(await o.olga('/inventory/movements/get', { movementId: receipt.id })).toMatchObject({
      status: 'posted',
    });

    // A requisition: a rejection sends it back with the approver's comment.
    const req = await o.olga('/procurement/requisitions', {
      documentDate: '2026-03-01',
      lines: [
        {
          itemId: cement.id,
          quantity: '5',
          estimatedPrice: '520',
          locationId: store.id,
          taxCategory: 'standard',
        },
      ],
    });
    expect(await o.olga('/procurement/requisitions/submit', { id: req.id })).toMatchObject({
      status: 'submitted',
    });
    await decideOnly('reject', 'Order next month');
    const back = await o.olga('/procurement/requisitions/get', { id: req.id });
    expect(back).toMatchObject({ status: 'draft' });
    const history = await o.olga('/platform/approvals/get', {
      documentType: 'procurement.requisition',
      documentId: req.id,
    });
    expect(history.status).toBe('rejected');
  });

  it('asks for a second approval when an open order is amended', async () => {
    const o = await organization();
    await o.olga('/platform/approval-rules', {
      documentType: 'procurement.order',
      name: 'Every order',
      priority: 1,
      stages: [{ steps: [{ approvers: [{ user: 'carl' }] }] }],
    });
    const approve = async () => {
      const mine = (await o.carl('/platform/approvals/mine', {})) as unknown as Body[];
      expect(mine).toHaveLength(1);
      await o.carl('/platform/approvals/decide', { taskId: mine[0]?.id, decision: 'approve' });
    };
    const supplier = await o.olga('/party/parties', {
      kind: 'organization',
      displayName: 'Harbour Building Supplies',
      roles: [{ role: 'supplier' }],
    });
    const accounts = (await o.olga('/accounting/accounts/list', {})) as unknown as {
      code: string;
      id: string;
    }[];
    const accountId = accounts.find((a) => a.code === '5300')?.id;
    const lines = (quantity: string) => [
      {
        description: 'Scaffold hire',
        accountId,
        quantity,
        unitPrice: '500',
        taxCategory: 'standard',
      },
    ];
    const order = await o.olga('/procurement/orders', {
      partyId: supplier.id,
      documentDate: '2026-03-01',
      lines: lines('1'),
    });
    await o.olga('/procurement/orders/submit', { id: order.id });
    await approve();

    const amended = await o.olga('/procurement/orders/amend', {
      id: order.id,
      lines: lines('100'),
    });
    expect(amended).toMatchObject({ status: 'draft', revision: 2 });
    expect(await o.olga('/procurement/orders/submit', { id: order.id })).toMatchObject({
      status: 'submitted',
    });
    await approve();
    expect(await o.olga('/procurement/orders/get', { id: order.id })).toMatchObject({
      status: 'open',
      revision: 2,
    });
  });

  it('stores personal data encrypted and reports the keys in use', async () => {
    const o = await organization();
    const ada = await o.olga('/party/parties', {
      kind: 'person',
      displayName: 'Ada',
      roles: [{ role: 'supplier' }],
      contacts: [{ name: 'Ada Lovelace', email: 'ada@example.com', phone: '+100200300' }],
      taxIdentifiers: [{ type: 'examplestan-tin', value: '123456784' }],
    });
    const rows = await t.pool.query<{
      encrypted_value: string | null;
      encryption_key_id: string;
      lookup_hash: string | null;
    }>(
      'SELECT encrypted_value, encryption_key_id, lookup_hash FROM cb_core.personal_data WHERE organization_id = $1',
      [o.organizationId],
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const row of rows.rows) {
      expect(row.encryption_key_id).toBe('demo-k1');
      expect(row.encrypted_value).toMatch(/^v2\./);
      expect(row.encrypted_value).not.toContain('example.com');
      expect(row.encrypted_value).not.toContain('123456784');
      if (row.lookup_hash !== null) expect(row.lookup_hash).toMatch(/^demo-s1:/);
    }
    const status = await o.olga('/platform/pii/key-status', {});
    expect(status.keys).toEqual([{ keyId: 'demo-k1', values: rows.rows.length }]);
    expect(await o.olga('/platform/pii/rekey', {})).toEqual({ rekeyed: 0, remaining: 0 });
    // Exact-match search still works through the keyed hash.
    const found = await o.olga('/party/tax-identifiers/find', {
      type: 'examplestan-tin',
      value: '123456784',
    });
    expect(JSON.stringify(found)).toContain(ada.id);
  });
});
