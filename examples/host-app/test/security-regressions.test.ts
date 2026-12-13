// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, systemActor, testOrganizationId } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { apiKeyResolver } from 'counterbook/platform';
import { headerIdentity, USER_HEADER } from 'counterbook/platform/dev';
import { hostPluginsWithPlatform } from '../src/plugins.js';

// The flaws found in the 0.2.0 review, reproduced over HTTP. Each one must stay fixed.
const identity = headerIdentity();
const plugins = hostPluginsWithPlatform(identity);
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: { basePath: '/api', resolveCallContext: apiKeyResolver(identity, () => t.core) },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id: string };

function caller(organizationId: string, who: { user?: string; key?: string }, method = 'POST') {
  return async (path: string, body: unknown = {}) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-counterbook-organization': organizationId,
    };
    if (who.user) headers[USER_HEADER] = who.user;
    if (who.key) headers.authorization = `Bearer ${who.key}`;
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
  };
}

async function organization() {
  const organizationId = testOrganizationId();
  await t.core.api.platform.createOrganization(
    { ownerUserId: 'olga' },
    { actor: systemActor('sign-up'), organizationId },
  );
  const owner = caller(organizationId, { user: 'olga' });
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
  return { organizationId, owner, ok };
}

describe('security regressions from the 0.2.0 review', () => {
  it('rotating a key needs the permissions the client holds', async () => {
    const o = await organization();
    const accounting = await o.ok('/platform/roles', {
      key: 'accounting',
      name: 'Accounting',
      permissions: ['accounting.*'],
    });
    const clientManager = await o.ok('/platform/roles', {
      key: 'client-manager',
      name: 'Client manager',
      permissions: ['platform.client.manage'],
    });
    const made = await o.ok('/platform/api-clients', { name: 'Integration' });
    const integration = made.client as Body;
    await o.ok('/platform/grants', { clientId: integration.id, roleId: accounting.id });
    await o.ok('/platform/members', { userId: 'mallory' });
    await o.ok('/platform/grants', { userId: 'mallory', roleId: clientManager.id });

    const mallory = caller(o.organizationId, { user: 'mallory' });
    expect((await mallory('/accounting/accounts/list')).status).toBe(403);
    const rotated = await mallory('/platform/api-clients/rotate', { clientId: integration.id });
    expect(rotated.status).toBe(403);
    expect(rotated.body.code).toBe('PLATFORM_GRANT_ESCALATION');
    const real = caller(o.organizationId, { key: made.key as string });
    expect((await real('/accounting/accounts/list')).status).toBe(200);
  });

  it('a branch admin cannot act on the whole organization', async () => {
    const o = await organization();
    const a = await o.ok('/platform/scopes', { type: 'branch', code: 'A', name: 'A' });
    const b = await o.ok('/platform/scopes', { type: 'branch', code: 'B', name: 'B' });
    const admin = await o.ok('/platform/roles', {
      key: 'branch-admin',
      name: 'Branch admin',
      permissions: ['platform.grant.manage', 'platform.scope.manage', 'platform.role.manage'],
    });
    const reader = await o.ok('/platform/roles', {
      key: 'reader',
      name: 'Reader',
      permissions: ['accounting.*'],
    });
    await o.ok('/platform/members', { userId: 'bob' });
    await o.ok('/platform/members', { userId: 'carol' });
    await o.ok('/platform/grants', { userId: 'bob', roleId: admin.id, scopeId: a.id });
    const orgWide = await o.ok('/platform/grants', { userId: 'carol', roleId: reader.id });

    const bob = caller(o.organizationId, { user: 'bob' });
    expect((await bob('/platform/grants/revoke', { grantId: orgWide.id })).status).toBe(403);
    expect((await o.ok('/platform/grants/list', { userId: 'carol' })) as unknown).toHaveLength(1);
    expect(
      (await bob('/platform/roles/update', { roleId: reader.id, permissions: [] })).status,
    ).toBe(403);
    expect((await bob('/platform/scopes/move', { scopeId: b.id, parentId: a.id })).status).toBe(
      403,
    );
  });

  it('an amount too large for its column is a client error', async () => {
    const o = await organization();
    const r = await o.owner('/accounting/journals', {
      postingDate: '2026-01-10',
      currency: 'USD',
      lines: [
        { account: { code: '1010' }, debit: '99999999999999999999999999999' },
        { account: { code: '3100' }, credit: '99999999999999999999999999999' },
      ],
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
  });

  it('a wrong method is 405 with Allow', async () => {
    const o = await organization();
    const r = await caller(o.organizationId, { user: 'olga' }, 'PUT')('/accounting/journals');
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('POST');
  });

  it('an error message is readable, with the key beside it', async () => {
    const o = await organization();
    const r = await caller(o.organizationId, { user: 'nobody' })('/accounting/accounts/list');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'FORBIDDEN', i18nKey: 'errors.FORBIDDEN' });
    expect(r.body.message).not.toMatch(/^errors\./);
  });
});
