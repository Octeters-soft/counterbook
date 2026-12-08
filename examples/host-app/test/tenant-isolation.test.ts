// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, systemActor, testOrganizationId } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import {
  coreGlobalTables,
  isolationCases,
  organizationColumnCheck,
  tenantIsolationSweep,
} from 'counterbook/test-utils/isolation';
import type { IsolationReport, Organization } from 'counterbook/test-utils/isolation';
import { headerIdentity, USER_HEADER } from 'counterbook/platform/dev';
import { accountingIsolationCases } from 'counterbook/accounting/testing';
import { platformIsolationCases } from 'counterbook/platform/testing';
import { hostPluginsWithPlatform } from '../src/plugins.js';
import { buildWorld } from './support/world.js';
import type { Body } from './support/world.js';

// The tenant isolation sweep over every service of every plugin in the host app.
const identity = headerIdentity();
const plugins = hostPluginsWithPlatform(identity);
let t: TestCore<typeof plugins>;
let report: IsolationReport;
/** Organization A's rows the cross-scope cases aim at, recorded by `seed`. */
const at = { north: '', south: '', contact: '', customer: '', southBooking: '' };

function http(organizationId: string, userId: string) {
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

function caller(o: Organization) {
  const send = http(o.organizationId, o.actor.type === 'user' ? o.actor.userId : '');
  const call = async (path: string, body: unknown): Promise<Body> => {
    const r = await send(path, body);
    if (r.status !== 200) throw new Error(`${path}: ${String(r.status)} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { send, call };
}

/** A new organization with its owner, accounting set up so B's calls get past set-up checks. */
async function organization(label: 'A' | 'B'): Promise<Organization> {
  const organizationId = testOrganizationId();
  const userId = `owner-${label.toLowerCase()}-${organizationId.slice(-6)}`;
  await t.core.api.platform.createOrganization(
    { ownerUserId: userId },
    { actor: systemActor('sign-up'), organizationId },
  );
  const o: Organization = { organizationId, actor: { type: 'user', userId } };
  if (label === 'B') {
    const { call } = caller(o);
    await call('/accounting/setup', {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    });
    await call('/accounting/fiscal-years', {
      code: 'FY26',
      startDate: '2026-01-01',
      layout: 'monthly',
    });
    await call('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  }
  return o;
}

/** Organization A: the shared world, plus the events agency and platform's own rows. */
async function seed(a: Organization): Promise<void> {
  const { call, send } = caller(a);
  const world = await buildWorld(call, send);
  const north = await call('/platform/scopes', { type: 'branch', code: 'N', name: 'North' });
  const south = await call('/platform/scopes', { type: 'branch', code: 'S', name: 'South' });
  const contact = await call('/contacts', { name: 'Gala Co', email: 'g@example.com' });
  const booking = await call('/events-agency/bookings', {
    contactId: contact.id,
    partyId: world.customer.id,
    title: 'North gala',
    branchId: north.id,
  });
  const southBooking = await call('/events-agency/bookings', {
    contactId: contact.id,
    partyId: world.customer.id,
    title: 'South gala',
    branchId: south.id,
  });
  Object.assign(at, {
    north: north.id,
    south: south.id,
    contact: contact.id,
    customer: world.customer.id,
    southBooking: southBooking.id,
  });
  await call('/events-agency/quotes', {
    bookingId: booking.id,
    amount: '1200',
    documentDate: '2026-03-01',
  });
  const clerk = await call('/platform/roles', {
    key: 'clerk',
    name: 'Clerk',
    permissions: ['events-agency.*'],
  });
  await call('/platform/members', { userId: 'nina' });
  await call('/platform/grants', { userId: 'nina', roleId: clerk.id, scopeId: north.id });
  const made = await call('/platform/api-clients', { name: 'A sync' });
  await call('/platform/grants', { clientId: (made.client as Body).id, roleId: clerk.id });
}

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
  });
  report = await tenantIsolationSweep({
    core: t.core,
    pool: t.pool,
    organization,
    seed,
    cases: {
      ...platformIsolationCases,
      ...accountingIsolationCases,
      // A caller who holds a permission at branch North only.
      ...isolationCases('events-agency', {
        createBooking: {
          crossScope: () => ({
            permission: 'events-agency.booking.create',
            allowedScopeId: at.north,
            input: { contactId: at.contact, partyId: at.customer, title: 'x', branchId: at.south },
          }),
        },
        listBookings: {
          crossScope: () => ({
            permission: 'events-agency.booking.read',
            allowedScopeId: at.north,
            input: { contactId: at.contact },
            hiddenIds: [at.southBooking],
          }),
        },
      }),
    },
  });
}, 600_000);
afterAll(async () => {
  await t.close();
});

describe('tenant isolation across the host app', () => {
  it('finds no isolation failure in any service', () => {
    expect(report.failures).toEqual([]);
    expect(report.crashes).toEqual([]);
  });

  it('reaches every service of every plugin, or exempts it with a reason', () => {
    const swept = new Set(report.results.map((r) => r.service));
    for (const name of Object.keys(report.exempt)) swept.delete(name);
    expect(report.reached).toEqual([...swept].sort());
  });

  it('keeps every table per organization, except the listed global ones', async () => {
    expect(await organizationColumnCheck(t.pool, coreGlobalTables)).toEqual([]);
  });
});
