// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BetterAuthLike } from 'counterbook';
import { createTestCore } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { betterAuthIdentity } from 'counterbook/platform/better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { authMember, createHostAuth, hostHandler } from '../src/auth.js';
import type { HostAuth } from '../src/auth.js';
import { hostPluginsWithPlatform } from '../src/plugins.js';

// The host app on better-auth: better-auth owns sign-up, organizations and members, all
// over HTTP next to counterbook's routes; platform decides every counterbook call.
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

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: { basePath: '/api', resolveCallContext: (r) => identity.resolveCallContext(r) },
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

type Body = Record<string, unknown> & { id: string };

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await handle(
    new Request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost', ...headers },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : null) as Body,
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .join('; '),
  };
}

/** Signs a user up through better-auth's own route; returns a client carrying the session. */
async function signUp(name: string) {
  const email = `${name}.${crypto.randomUUID().slice(0, 8)}@example.com`;
  const r = await post('/auth/sign-up/email', { email, password: 'correct-horse-battery', name });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const cookie = r.cookie;
  const call = (path: string, body: unknown, organizationId?: string) =>
    post(path, body, {
      cookie,
      ...(organizationId ? { 'x-counterbook-organization': organizationId } : {}),
    });
  return { email, call, userId: (r.body.user as { id: string }).id };
}

describe('the host app on better-auth', () => {
  it('runs a branch clerk from sign-up to removal over HTTP', async () => {
    const olga = await signUp('olga');
    const created = await olga.call('/auth/organization/create', {
      name: 'Gala Events',
      slug: `gala-${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const organizationId = created.body.id;
    // No organization header: better-auth's active organization is used, and olga owns it.
    const ok = async (path: string, body: unknown) => {
      const r = await olga.call(path, body);
      expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200);
      return r.body;
    };
    const north = await ok('/platform/scopes', { type: 'branch', code: 'N', name: 'North' });
    const south = await ok('/platform/scopes', { type: 'branch', code: 'S', name: 'South' });
    const contact = await ok('/contacts', { name: 'Gala Co', email: 'g@example.com' });
    const customer = await ok('/party/parties', {
      kind: 'organization',
      displayName: 'Gala Co',
      roles: [{ role: 'customer' }],
    });
    const clerk = await ok('/platform/roles', {
      key: 'events-clerk',
      name: 'Events clerk',
      permissions: ['events-agency.booking.create', 'events-agency.booking.read'],
    });

    // Nina joins through a better-auth invitation.
    const nina = await signUp('nina');
    const invited = await olga.call('/auth/organization/invite-member', {
      email: nina.email,
      role: 'member',
      organizationId,
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    // Before accepting she is not a member, so a grant is refused.
    const early = await olga.call('/platform/grants', { userId: nina.userId, roleId: clerk.id });
    expect(early.body).toMatchObject({ code: 'PLATFORM_NOT_MEMBER' });
    const accepted = await nina.call('/auth/organization/accept-invitation', {
      invitationId: invited.body.id,
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    // A plain better-auth member holds nothing in counterbook until granted.
    const booking = (branchId: string, title: string) => ({
      contactId: contact.id,
      partyId: customer.id,
      title,
      branchId,
    });
    expect(
      (await nina.call('/events-agency/bookings', booking(north.id, 'x'), organizationId)).status,
    ).toBe(403);
    await ok('/platform/grants', { userId: nina.userId, roleId: clerk.id, scopeId: north.id });
    await ok('/events-agency/bookings', booking(south.id, 'South gala'));
    const mine = await nina.call(
      '/events-agency/bookings',
      booking(north.id, 'North gala'),
      organizationId,
    );
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(
      (await nina.call('/events-agency/bookings', booking(south.id, 'No'), organizationId)).status,
    ).toBe(403);
    const listed = await nina.call(
      '/events-agency/bookings/list',
      { contactId: contact.id },
      organizationId,
    );
    expect((listed.body as unknown as Body[]).map((b) => b.title)).toEqual(['North gala']);

    // Removing her in better-auth stops her at once, and its hook drops her grants.
    const removed = await olga.call('/auth/organization/remove-member', {
      memberIdOrEmail: nina.email,
      organizationId,
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(
      (await nina.call('/events-agency/bookings/list', { contactId: contact.id }, organizationId))
        .status,
    ).toBe(403);
    expect(await ok('/platform/grants/list', { userId: nina.userId })).toEqual([]);
  });

  it('answers 401 without a session, 403 outside one’s organizations, 400 with none', async () => {
    expect((await post('/platform/scopes/list', {})).status).toBe(401);
    const oscar = await signUp('oscar');
    const own = await oscar.call('/auth/organization/create', {
      name: 'Oscar Ltd',
      slug: `oscar-${crypto.randomUUID().slice(0, 8)}`,
    });
    const mallory = await signUp('mallory');
    expect((await mallory.call('/platform/scopes/list', {}, own.body.id)).status).toBe(403);
    // Signed in, with no active organization and no header: core asks for one.
    const none = await mallory.call('/platform/scopes/list', {});
    expect(none.status).toBe(400);
    expect(none.body).toMatchObject({ code: 'ORGANIZATION_REQUIRED' });
  });
});
