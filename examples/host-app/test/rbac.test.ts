// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, systemActor, testOrganizationId } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { headerIdentity, USER_HEADER } from 'counterbook/platform/dev';
import { hostPluginsWithPlatform } from '../src/plugins.js';

// Platform RBAC in the host app, over HTTP: branches as scopes and as a dimension, a clerk
// limited to one branch, and the events agency checking each booking's real branch.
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

function client(organizationId: string, userId: string, scope?: string) {
  return async (path: string, body: unknown) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [USER_HEADER]: userId,
      'x-counterbook-organization': organizationId,
      ...(scope ? { 'x-counterbook-scope': scope } : {}),
    };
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

async function organization(ownerUserId = 'olga') {
  const organizationId = testOrganizationId();
  await t.core.api.platform.createOrganization(
    { ownerUserId },
    { actor: systemActor('sign-up'), organizationId },
  );
  const owner = client(organizationId, ownerUserId);
  const ok = async (path: string, body: unknown) => {
    const r = await owner(path, body);
    expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200);
    return r.body;
  };
  await ok('/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  });
  await ok('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  await ok('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  const north = await ok('/platform/scopes', { type: 'branch', code: 'N', name: 'North' });
  const south = await ok('/platform/scopes', { type: 'branch', code: 'S', name: 'South' });
  const contact = await ok('/contacts', { name: 'Gala Co', email: 'g@example.com' });
  const customer = await ok('/party/parties', {
    kind: 'organization',
    displayName: 'Gala Co',
    roles: [{ role: 'customer' }],
  });
  return { organizationId, ok, owner, north, south, contact, customer };
}

describe('platform RBAC in the host app', () => {
  it('limits a clerk to the bookings of their branch', async () => {
    const o = await organization();
    await o.ok('/platform/members', { userId: 'nina' });
    const clerk = await o.ok('/platform/roles', {
      key: 'events-clerk',
      name: 'Events clerk',
      permissions: ['events-agency.booking.create', 'events-agency.booking.read'],
    });
    await o.ok('/platform/grants', { userId: 'nina', roleId: clerk.id, scopeId: o.north.id });
    const booking = (branchId: string, title: string) => ({
      contactId: o.contact.id,
      partyId: o.customer.id,
      title,
      branchId,
    });
    const southGala = await o.ok('/events-agency/bookings', booking(o.south.id, 'South gala'));
    expect(southGala.branchId).toBe(o.south.id);

    const nina = client(o.organizationId, 'nina');
    const mine = await nina('/events-agency/bookings', booking(o.north.id, 'North gala'));
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    // The booking's own branch is checked, whatever the caller claims.
    expect((await nina('/events-agency/bookings', booking(o.south.id, 'Not mine'))).status).toBe(
      403,
    );
    const atSouth = client(o.organizationId, 'nina', `branch:${o.south.id}`);
    expect(
      (await atSouth('/events-agency/bookings', booking(o.south.id, 'Still not'))).status,
    ).toBe(403);
    // Lists show only what the clerk reaches; the owner sees both.
    const listed = await nina('/events-agency/bookings/list', { contactId: o.contact.id });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect((listed.body as unknown as Body[]).map((b) => b.title)).toEqual(['North gala']);
    const all = await o.ok('/events-agency/bookings/list', { contactId: o.contact.id });
    expect((all as unknown as Body[]).map((b) => b.title).sort()).toEqual([
      'North gala',
      'South gala',
    ]);
  });

  it('uses a branch as an accounting dimension, refusing ids that are not branches', async () => {
    const o = await organization();
    const journal = (branch: string) => ({
      postingDate: '2026-02-10',
      currency: 'USD',
      lines: [
        { account: { code: '5300' }, debit: '1200', dimensions: { branch } },
        { account: { code: '1010' }, credit: '1200' },
      ],
    });
    const draft = await o.ok('/accounting/journals', journal(o.north.id));
    const posted = await o.ok('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: draft.id,
    });
    expect(posted.status).toBe('posted');
    const other = await organization();
    for (const bad of [other.north.id, 'north']) {
      const r = await o.owner('/accounting/journals', journal(bad));
      expect(r.body).toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });
    }
  });

  it('refuses a stranger and another organization’s owner', async () => {
    const o = await organization();
    const other = await organization('oscar');
    expect(other.organizationId).not.toBe(o.organizationId);
    const stranger = client(o.organizationId, 'mallory');
    expect((await stranger('/platform/scopes/list', {})).status).toBe(403);
    const oscar = client(o.organizationId, 'oscar');
    expect((await oscar('/events-agency/bookings/list', { contactId: o.contact.id })).status).toBe(
      403,
    );
    // Oscar's own organization's branch is not a scope here.
    const scoped = client(o.organizationId, 'olga', `branch:${other.north.id}`);
    expect((await scoped('/events-agency/bookings/list', { contactId: o.contact.id })).status).toBe(
      404,
    );
  });
});
