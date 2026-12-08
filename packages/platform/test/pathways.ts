// SPDX-License-Identifier: MIT
import { contribute, defineService, definePlugin } from '@counterbook/core';
import type { BetterAuthLike } from '@counterbook/core';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { organization } from 'better-auth/plugins/organization';
import { and, eq } from 'drizzle-orm';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { z } from 'zod';
import {
  apiKeyResolver,
  platform,
  reachableScopes,
  requireScope,
  scopeTypesPoint,
} from '../src/index.js';
import type { IdentityProvider } from '../src/index.js';
import { betterAuthIdentity, counterbookOrganizationHooks } from '../src/better-auth.js';
import type { BetterAuthIdentityOptions } from '../src/better-auth.js';
import { headerIdentity, USER_HEADER } from '../src/dev.js';

/** A plugin standing for any counterbook plugin: one service checked at a branch. */
export const suitePlugin = definePlugin({
  id: 'suite',
  version: '0.0.0',
  dependsOn: { platform: '*' },
  services: {
    touch: defineService({
      input: z.object({ branchId: z.string().optional() }),
      output: z.object({ ok: z.literal(true) }),
      permission: 'suite.write',
      kind: 'mutation',
      async handler(input, ctx) {
        if (input.branchId) await requireScope(ctx, 'suite.write', input.branchId);
        return { ok: true as const };
      },
    }),
    reach: defineService({
      input: z.object({}),
      output: z.union([z.literal('all'), z.array(z.string())]),
      permission: 'suite.read',
      kind: 'query',
      async handler(_input, ctx) {
        const r = await reachableScopes(ctx, 'suite.read');
        return r === 'all' ? 'all' : [...r].sort();
      },
    }),
  },
  endpoints: [
    { method: 'POST', path: '/suite/touch', service: 'touch' },
    { method: 'POST', path: '/suite/reach', service: 'reach' },
  ],
  permissions: [{ id: 'suite.write' }, { id: 'suite.read' }],
  contributes: [contribute(scopeTypesPoint, { type: 'branch', parents: [] })],
});

/** better-auth's `member` table as a host's Drizzle schema declares it (CLI output). */
export const baMember = pgTable('member', {
  id: text('id').primaryKey(),
  organizationId: text('organizationId').notNull(),
  userId: text('userId').notNull(),
  role: text('role').notNull(),
  createdAt: timestamp('createdAt').notNull(),
});

function makePlugins(identity: IdentityProvider) {
  return [platform({ identity }), suitePlugin] as const;
}
export type SuitePlugins = ReturnType<typeof makePlugins>;

export interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> & { id?: string; code?: string };
}

/** What the shared suite needs from an identity pathway. */
export interface World {
  readonly name: 'simple' | 'better-auth';
  readonly t: TestCore<SuitePlugins>;
  /** A new organization owned by a new user called `owner`. Returns ids. */
  organization(owner: string): Promise<{ organizationId: string; ownerId: string }>;
  /** Makes `name` a member (better-auth role `member` unless given). Returns the user id. */
  addMember(
    organizationId: string,
    ownerName: string,
    name: string,
    role?: string,
  ): Promise<string>;
  /** Removes a member the pathway's own way (better-auth API, or platform.removeMember). */
  removeMember(organizationId: string, ownerName: string, name: string): Promise<void>;
  /** An HTTP call as `name` (a user that may belong to no organization) in `organizationId`. */
  call(
    name: string,
    path: string,
    body: unknown,
    options?: { organizationId?: string; scope?: string },
  ): Promise<Reply>;
  /** A request with no user at all. */
  anonymous(path: string, body: unknown): Promise<Reply>;
  /** A request authenticated by an API key, with optional extra headers. */
  withKey(
    key: string,
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<Reply>;
  close(): Promise<void>;
}

async function send(
  t: TestCore<SuitePlugins>,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Reply> {
  const res = await t.core.handler(
    new Request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Reply['body'] };
}

function routing(options?: { organizationId?: string; scope?: string }) {
  return {
    ...(options?.organizationId ? { 'x-counterbook-organization': options.organizationId } : {}),
    ...(options?.scope ? { 'x-counterbook-scope': options.scope } : {}),
  };
}

export async function simpleWorld(): Promise<World> {
  const identity = headerIdentity();
  const t: TestCore<SuitePlugins> = await createTestCore({
    plugins: makePlugins(identity),
    http: {
      basePath: '/api',
      resolveCallContext: (r) => apiKeyResolver(identity, () => t.core)(r),
    },
  });
  const ids = new Map<string, string>();
  const idOf = (name: string) => {
    let id = ids.get(name);
    if (!id) {
      id = `${name}_${crypto.randomUUID().slice(0, 8)}`;
      ids.set(name, id);
    }
    return id;
  };
  const as = (organizationId: string, name: string) => ({
    actor: { type: 'user' as const, userId: idOf(name) },
    organizationId,
  });
  return {
    name: 'simple',
    t,
    async organization(owner) {
      const organizationId = testOrganizationId();
      await t.core.api.platform.createOrganization(
        { ownerUserId: idOf(owner) },
        { actor: systemActor('sign-up'), organizationId },
      );
      return { organizationId, ownerId: idOf(owner) };
    },
    async addMember(organizationId, ownerName, name) {
      await t.core.api.platform.addMember({ userId: idOf(name) }, as(organizationId, ownerName));
      return idOf(name);
    },
    async removeMember(organizationId, ownerName, name) {
      await t.core.api.platform.removeMember({ userId: idOf(name) }, as(organizationId, ownerName));
    },
    call: (name, path, body, options) =>
      send(t, path, body, { [USER_HEADER]: idOf(name), ...routing(options) }),
    anonymous: (path, body) => send(t, path, body, {}),
    withKey: (key, path, body, headers = {}) =>
      send(t, path, body, { authorization: `Bearer ${key}`, ...headers }),
    close: () => t.close(),
  };
}

export interface BetterAuthWorld extends World {
  readonly auth: ReturnType<typeof createAuth>;
  /** The better-auth session cookie of `name`, signing them up on first use. */
  cookie(name: string): Promise<string>;
  /** Changes a member's better-auth role (comma-separated for several). */
  setRole(organizationId: string, ownerName: string, name: string, role: string): Promise<void>;
}

function createAuth(pool: pg.Pool, hooks: ReturnType<typeof counterbookOrganizationHooks>) {
  return betterAuth({
    database: pool,
    baseURL: 'http://localhost',
    secret: 'counterbook-platform-test-secret-0123456789abcdef',
    emailAndPassword: { enabled: true },
    telemetry: { enabled: false },
    logger: { level: 'error' },
    plugins: [organization({ organizationHooks: hooks })],
  });
}

/**
 * A real better-auth instance on the test core's own database. better-auth is created after
 * the core here because the test database exists only then; the identity reaches it lazily.
 */
export async function betterAuthWorld(
  options: Omit<BetterAuthIdentityOptions, 'auth' | 'memberTable'> = {},
): Promise<BetterAuthWorld> {
  const holder: { auth?: ReturnType<typeof createAuth> } = {};
  const lazy: BetterAuthLike = {
    api: {
      getSession: (args) => {
        if (!holder.auth) throw new Error('better-auth not ready');
        return holder.auth.api.getSession(args);
      },
    },
  };
  const identity = betterAuthIdentity({ ...options, auth: lazy, memberTable: baMember });
  const t: TestCore<SuitePlugins> = await createTestCore({
    plugins: makePlugins(identity),
    http: {
      basePath: '/api',
      resolveCallContext: (r) => apiKeyResolver(identity, () => t.core)(r),
    },
  });
  const ready = createAuth(
    t.pool,
    counterbookOrganizationHooks(() => t.core),
  );
  holder.auth = ready;
  const { runMigrations } = await getMigrations(ready.options);
  await runMigrations();

  const users = new Map<string, { id: string; cookie: string }>();
  async function user(name: string) {
    const known = users.get(name);
    if (known) return known;
    const email = `${name}.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const { headers, response } = await ready.api.signUpEmail({
      body: { email, password: 'correct-horse-battery', name },
      returnHeaders: true,
    });
    const setCookie = headers.get('set-cookie') ?? '';
    const cookie = setCookie
      .split(/,(?=\s*[\w.-]+=)/)
      .map((c) => c.split(';')[0]?.trim() ?? '')
      .filter(Boolean)
      .join('; ');
    const made = { id: response.user.id, cookie };
    users.set(name, made);
    return made;
  }
  const headersOf = async (name: string) => new Headers({ cookie: (await user(name)).cookie });
  async function memberId(organizationId: string, name: string) {
    const u = await user(name);
    const [row] = await t.db
      .select({ id: baMember.id })
      .from(baMember)
      .where(and(eq(baMember.organizationId, organizationId), eq(baMember.userId, u.id)));
    if (!row) throw new Error(`${name} is not a member`);
    return row.id;
  }

  return {
    name: 'better-auth',
    t,
    auth: ready,
    cookie: async (name) => (await user(name)).cookie,
    async organization(owner) {
      const u = await user(owner);
      const org = await ready.api.createOrganization({
        body: { name: `Org of ${owner}`, slug: `org-${crypto.randomUUID().slice(0, 12)}` },
        headers: await headersOf(owner),
      });
      return { organizationId: org.id, ownerId: u.id };
    },
    async addMember(organizationId, _ownerName, name, role = 'member') {
      const u = await user(name);
      await ready.api.addMember({
        body: { userId: u.id, organizationId, role: role as 'member' },
      });
      return u.id;
    },
    async removeMember(organizationId, ownerName, name) {
      await ready.api.removeMember({
        body: { memberIdOrEmail: await memberId(organizationId, name), organizationId },
        headers: await headersOf(ownerName),
      });
    },
    async setRole(organizationId, ownerName, name, role) {
      await ready.api.updateMemberRole({
        body: {
          memberId: await memberId(organizationId, name),
          organizationId,
          role: role.split(','),
        },
        headers: await headersOf(ownerName),
      });
    },
    call: async (name, path, body, opts) =>
      send(t, path, body, { cookie: (await user(name)).cookie, ...routing(opts) }),
    anonymous: (path, body) => send(t, path, body, {}),
    withKey: (key, path, body, headers = {}) =>
      send(t, path, body, { authorization: `Bearer ${key}`, ...headers }),
    close: () => t.close(),
  };
}
