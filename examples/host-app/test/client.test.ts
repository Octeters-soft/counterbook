// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, defineClientPlugin, isApiError } from 'counterbook/client';
import type { ClientEndpoint, FetchLike, HttpMethod } from 'counterbook/client';
import type { BetterAuthLike, PluginDefinition } from 'counterbook';
import { accountingClient } from 'counterbook/accounting/client';
import { budgetClient } from 'counterbook/budget/client';
import { inventoryClient } from 'counterbook/inventory/client';
import { itemClient } from 'counterbook/item/client';
import { ledgerClient } from 'counterbook/ledger/client';
import { partyClient } from 'counterbook/party/client';
import { platformClient } from 'counterbook/platform/client';
import { procurementClient } from 'counterbook/procurement/client';
import { apiKeyResolver } from 'counterbook/platform';
import { betterAuthIdentity } from 'counterbook/platform/better-auth';
import { headerIdentity } from 'counterbook/platform/dev';
import { dummyClient } from '@counterbook-examples/dummy-core/client';
import { eventsAgencyClient } from '@counterbook-examples/industry-plugin-example/client';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { generateInput } from 'counterbook/test-utils/isolation';
import { getMigrations } from 'better-auth/db/migration';
import { authMember, createHostAuth, hostHandler } from '../src/auth.js';
import type { HostAuth } from '../src/auth.js';
import { hostPlugins, hostPluginsWithPlatform } from '../src/plugins.js';

// The typed client over the host app's real HTTP handler.
const clients = [
  accountingClient(),
  budgetClient(),
  inventoryClient(),
  itemClient(),
  ledgerClient(),
  partyClient(),
  platformClient(),
  procurementClient(),
  dummyClient(),
  eventsAgencyClient(),
] as const;

const BASE = 'http://localhost/api';

describe('client plugins', () => {
  it("share each plugin's own endpoint list, and every plugin with endpoints has one", () => {
    const plugins: readonly PluginDefinition[] = hostPluginsWithPlatform(headerIdentity());
    const withEndpoints = plugins.filter((p) => (p.endpoints?.length ?? 0) > 0);
    expect(clients.map((c) => c.id).sort()).toEqual(withEndpoints.map((p) => p.id).sort());
    for (const c of clients) {
      expect(c.endpoints, c.id).toBe(plugins.find((p) => p.id === c.id)?.endpoints);
    }
  });
});

describe('the client over the host app', () => {
  // Everything is allowed, except for the user `reader`, who may do nothing.
  const plugins = hostPlugins({
    authorize: (_permission, actor) => !(actor.type === 'user' && actor.userId === 'reader'),
  });
  let t: TestCore<typeof plugins>;
  const fetch: FetchLike = (url, init) => t.core.handler(new Request(url, init));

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

  function api(organizationId: string, userId = 'clerk') {
    return createClient({
      baseURL: BASE,
      plugins: clients,
      fetch,
      headers: { 'x-org': organizationId, 'x-user': userId },
    });
  }

  async function setUpAccounting(c: ReturnType<typeof api>) {
    await c.accounting.setup({
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    });
    await c.accounting.createFiscalYear({
      code: 'FY26',
      startDate: '2026-01-01',
      layout: 'monthly',
    });
    return c.accounting.applyCoaTemplate({ templateId: 'examplestan-standard' });
  }

  it('calls every plugin through its typed client, with amounts as strings', async () => {
    const c = api(testCallContext().organizationId ?? '');
    const chart = await setUpAccounting(c);
    expect(chart.accounts.length).toBeGreaterThan(0);
    // GET with no input, and the JSON-body variant of a service that also has a GET.
    expect(await c.accounting.listFiscalYears()).toHaveLength(1);
    expect((await c.accounting.listAccounts({ leavesOnly: true })).length).toBeGreaterThan(0);

    const supplier = await c.party.create({
      kind: 'organization',
      displayName: 'Harbour Building Supplies',
      roles: [{ role: 'supplier' }],
    });
    // GET with a path parameter.
    expect(await c.party.get({ partyId: supplier.id })).toMatchObject({ id: supplier.id });

    const bag = await c.item.createUnit({ code: 'bag', name: 'Bag' });
    expect(bag).toMatchObject({ code: 'bag' });
    expect(await c.inventory.createLocation({ code: 'W', name: 'Warehouse' })).toMatchObject({
      code: 'W',
    });

    await c.accounting.importGlOpeningBalances({
      batchRef: 'cutover',
      goLiveDate: '2026-01-01',
      lines: [
        { account: { code: '1010' }, amount: 500000n },
        { account: { code: '3100' }, amount: '-500000' },
      ],
    });
    const balances = await c.ledger.balances({ book: 'gl', asset: 'USD/2', nonZero: true });
    expect(balances.length).toBeGreaterThan(0);
    for (const row of balances) {
      expect(typeof row.posted).toBe('string');
      expect(typeof row.available).toBe('string');
    }

    const contact = await c.dummy.createContact({ name: 'Gala Co', email: 'g@example.com' });
    expect(await c.dummy.getContact({ id: contact.id })).toMatchObject({ id: contact.id });
    const customer = await c.party.create({
      kind: 'organization',
      displayName: 'Gala Co',
      roles: [{ role: 'customer' }],
    });
    const booking = await c['events-agency'].createBooking({
      contactId: contact.id,
      partyId: customer.id,
      title: 'Summer gala',
    });
    expect(booking).toMatchObject({ title: 'Summer gala' });
  });

  it('replays a write with the same idempotency key, and not without one', async () => {
    const c = api(testCallContext().organizationId ?? '');
    const input = {
      kind: 'organization',
      displayName: 'Quay Cement',
      roles: [{ role: 'supplier' }],
    } as const;
    const key = crypto.randomUUID();
    const first = await c.party.create(input, { idempotencyKey: key });
    expect(await c.party.create(input, { idempotencyKey: key })).toEqual(first);
    expect((await c.party.create(input)).id).not.toBe(first.id);
  });

  it('throws ApiError with the server code and status', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const invalid: unknown = await api(organizationId)
      .item.createUnit({ code: '', name: '' })
      .catch((e: unknown) => e);
    expect(isApiError(invalid, 'VALIDATION_FAILED')).toBe(true);
    expect(invalid).toMatchObject({ status: 400 });

    await expect(
      api(organizationId, 'reader').item.createUnit({ code: 'kg', name: 'Kilogram' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const anonymous = createClient({ baseURL: BASE, plugins: clients, fetch });
    await expect(anonymous.item.createUnit({ code: 'kg', name: 'Kilogram' })).rejects.toMatchObject(
      {
        code: 'UNAUTHENTICATED',
        status: 401,
      },
    );
  });

  it('reads leavesOnly from a query string', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    await setUpAccounting(api(organizationId));
    const res = await t.core.handler(
      new Request(`${BASE}/accounting/accounts?leavesOnly=true`, {
        headers: { 'x-org': organizationId, 'x-user': 'clerk' },
      }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as unknown[]).length).toBeGreaterThan(0);
  });

  it('accepts a generated input as a query string on every GET and DELETE endpoint', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    await setUpAccounting(api(organizationId));
    const queryMethod = (method: string) => method === 'GET' || method === 'DELETE';
    const services = t.core
      .services()
      .filter((s) => s.endpoints.some((e) => queryMethod(e.method)));
    expect(services.length).toBeGreaterThan(0);

    const failures: { service: string; code: string; params: unknown }[] = [];
    for (const service of services) {
      const endpoints: ClientEndpoint[] = service.endpoints
        .filter((e) => queryMethod(e.method))
        .map((e) => ({ method: e.method as HttpMethod, path: e.path, service: service.key }));
      const probe = createClient({
        baseURL: BASE,
        plugins: [defineClientPlugin(service.pluginId, endpoints)],
        fetch,
        headers: { 'x-org': organizationId, 'x-user': 'clerk' },
      }) as unknown as Record<string, Record<string, (input: unknown) => Promise<unknown>>>;
      const input = generateInput(service.input as never, () => undefined, { allFields: true });
      try {
        await probe[service.pluginId]?.[service.key]?.(input);
      } catch (err) {
        // Only a refused input fails the sweep: a missing row (404) is expected here.
        if (!isApiError(err)) throw err;
        if (err.code === 'VALIDATION_FAILED' || err.code === 'CLIENT_INPUT_INVALID') {
          failures.push({ service: service.name, code: err.code, params: err.params });
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('both callers through the client', () => {
  let auth: HostAuth | undefined;
  const lazyAuth: BetterAuthLike = {
    api: {
      getSession: (args) => {
        if (!auth) throw new Error('better-auth not ready');
        return auth.api.getSession(args);
      },
    },
  };
  const identity = betterAuthIdentity({ auth: lazyAuth, memberTable: authMember });
  const plugins = hostPluginsWithPlatform(identity);
  let t: TestCore<typeof plugins>;
  let handle: (request: Request) => Promise<Response>;
  const fetch: FetchLike = (url, init) => handle(new Request(url, init));

  beforeAll(async () => {
    t = await createTestCore({
      plugins,
      http: { basePath: '/api', resolveCallContext: apiKeyResolver(identity, () => t.core) },
    });
    auth = createHostAuth({
      pool: t.pool,
      secret: 'counterbook-host-app-test-secret-0123456789abcdef',
      baseURL: 'http://localhost',
      core: () => t.core,
    });
    await (await getMigrations(auth.options)).runMigrations();
    handle = hostHandler(auth, t.core);
  });
  afterAll(async () => {
    await t.close();
  });

  /** better-auth's own routes, which are not counterbook's and so not in the client. */
  async function authPost(path: string, body: unknown, cookie = '') {
    const res = await handle(
      new Request(`${BASE}/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie },
        body: JSON.stringify(body),
      }),
    );
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const cookies = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .join('; ');
    return { body: JSON.parse(text) as Record<string, unknown>, cookie: cookies || cookie };
  }

  it('works with a better-auth session cookie and with an API key', async () => {
    const email = `olga.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const signedUp = await authPost('/sign-up/email', {
      email,
      password: 'correct-horse-battery',
      name: 'Olga',
    });
    const created = await authPost(
      '/organization/create',
      { name: 'Gala Events', slug: `gala-${crypto.randomUUID().slice(0, 8)}` },
      signedUp.cookie,
    );
    const organizationId = created.body.id as string;

    const olga = createClient({
      baseURL: BASE,
      plugins: clients,
      fetch,
      headers: {
        cookie: signedUp.cookie,
        origin: 'http://localhost',
        'x-counterbook-organization': organizationId,
      },
    });
    const party = await olga.party.create({
      kind: 'organization',
      displayName: 'Gala Co',
      roles: [{ role: 'customer' }],
    });

    const reader = await olga.platform.createRole({
      key: 'party-reader',
      name: 'Party reader',
      permissions: ['party.*'],
    });
    const made = await olga.platform.createApiClient({ name: 'Sync' });
    await olga.platform.grant({ clientId: made.client.id, roleId: reader.id });
    expect(made.key).toMatch(/^cbk_/);

    const sync = createClient({
      baseURL: BASE,
      plugins: clients,
      fetch,
      headers: { authorization: `Bearer ${made.key ?? ''}` },
    });
    expect(await sync.party.get({ partyId: party.id })).toMatchObject({ id: party.id });
    await expect(sync.item.createUnit({ code: 'kg', name: 'Kilogram' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    const wrong = createClient({
      baseURL: BASE,
      plugins: clients,
      fetch,
      headers: { authorization: 'Bearer cbk_nothing_wrong' },
    });
    await expect(wrong.party.get({ partyId: party.id })).rejects.toMatchObject({ status: 401 });
  });
});
