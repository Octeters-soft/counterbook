// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemActor } from '@counterbook/test-utils';
import { parseApiKey } from '../src/index.js';
import { betterAuthWorld, simpleWorld } from './pathways.js';
import type { World } from './pathways.js';

// The same access scenarios pass on both identity pathways.
describe.each([
  { name: 'simple', make: simpleWorld },
  { name: 'better-auth', make: () => betterAuthWorld() },
])('access on the $name pathway', ({ make }) => {
  let w: World;
  beforeAll(async () => {
    w = await make();
  });
  afterAll(async () => {
    await w.close();
  });

  /** An organization owned by `ada` with the role `writer` (suite.*). */
  async function setup() {
    const { organizationId } = await w.organization('ada');
    const as = (name: string, path: string, body: unknown, scope?: string) =>
      w.call(name, path, body, { organizationId, ...(scope ? { scope } : {}) });
    const ok = async (path: string, body: unknown) => {
      const r = await as('ada', path, body);
      expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200);
      return r.body;
    };
    const writer = await ok('/platform/roles', {
      key: 'writer',
      name: 'Writer',
      permissions: ['suite.*'],
    });
    const north = await ok('/platform/scopes', { type: 'branch', code: 'N', name: 'North' });
    const south = await ok('/platform/scopes', { type: 'branch', code: 'S', name: 'South' });
    return { organizationId, as, ok, writer, north, south };
  }

  it('lets the owner do everything and refuses anyone without a session', async () => {
    const o = await setup();
    expect((await o.as('ada', '/suite/touch', {})).status).toBe(200);
    expect((await o.as('ada', '/suite/reach', {})).body).toBe('all');
    const me = await o.ok('/platform/access/me', {});
    expect(me.owner).toBe(true);
    expect((await w.anonymous('/suite/touch', {})).status).toBe(401);
  });

  it('refuses a stranger and a member without a grant, and allows a granted member', async () => {
    const o = await setup();
    expect((await o.as('mallory', '/suite/touch', {})).status).toBe(403);
    const bob = await w.addMember(o.organizationId, 'ada', 'bob');
    expect((await o.as('bob', '/suite/touch', {})).status).toBe(403);
    // Every member may read their own access.
    expect((await o.as('bob', '/platform/access/me', {})).body).toMatchObject({
      owner: false,
      permissions: [],
    });
    await o.ok('/platform/grants', { userId: bob, roleId: o.writer.id });
    expect((await o.as('bob', '/suite/touch', {})).status).toBe(200);
    expect(
      (await o.as('bob', '/platform/roles', { key: 'x', name: 'X', permissions: [] })).status,
    ).toBe(403);
  });

  it('limits a scoped grant to its branch', async () => {
    const o = await setup();
    const cleo = await w.addMember(o.organizationId, 'ada', 'cleo');
    await o.ok('/platform/grants', { userId: cleo, roleId: o.writer.id, scopeId: o.north.id });
    expect((await o.as('cleo', '/suite/touch', { branchId: o.north.id })).status).toBe(200);
    expect((await o.as('cleo', '/suite/touch', { branchId: o.south.id })).status).toBe(403);
    expect((await o.as('cleo', '/suite/touch', {}, `branch:${o.south.id}`)).status).toBe(403);
    expect((await o.as('cleo', '/suite/reach', {})).body).toEqual([o.north.id]);
  });

  it('stops a removed member at once and drops their grants', async () => {
    const o = await setup();
    const dan = await w.addMember(o.organizationId, 'ada', 'dan');
    await o.ok('/platform/grants', { userId: dan, roleId: o.writer.id });
    expect((await o.as('dan', '/suite/touch', {})).status).toBe(200);
    await w.removeMember(o.organizationId, 'ada', 'dan');
    expect((await o.as('dan', '/suite/touch', {})).status).toBe(403);
    expect(await o.ok('/platform/grants/list', { userId: dan })).toEqual([]);
    // Pruning again finds nothing; only the system actor may prune.
    const system = { actor: systemActor('schedule'), organizationId: o.organizationId };
    expect(await w.t.core.api.platform.pruneGrants({}, system)).toEqual({ users: [], grants: 0 });
    expect((await o.as('ada', '/platform/grants/prune', {})).status).toBe(403);
  });

  it('prunes grants a removed member kept when no hook ran', async () => {
    const o = await setup();
    const eve = await w.addMember(o.organizationId, 'ada', 'eve');
    const grant = await o.ok('/platform/grants', { userId: eve, roleId: o.writer.id });
    // Simulate a removal that skipped the cleanup: the grant stays but counts for nothing.
    await w.removeMember(o.organizationId, 'ada', 'eve');
    await w.t.pool.query(
      `INSERT INTO oc_platform.role_assignment (id, organization_id, user_id, role_id, created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, '{}'::jsonb)`,
      [o.organizationId, eve, grant.roleId],
    );
    expect((await o.as('eve', '/suite/touch', {})).status).toBe(403);
    const system = { actor: systemActor('schedule'), organizationId: o.organizationId };
    expect(await w.t.core.api.platform.pruneGrants({}, system)).toEqual({
      users: [eve],
      grants: 1,
    });
  });

  it('keeps each organization’s access to itself', async () => {
    const a = await setup();
    const b = await setup();
    // ada owns both here, so use a member of b instead.
    const fay = await w.addMember(b.organizationId, 'ada', 'fay');
    await b.ok('/platform/grants', { userId: fay, roleId: b.writer.id });
    expect((await b.as('fay', '/suite/touch', {})).status).toBe(200);
    expect((await a.as('fay', '/suite/touch', {})).status).toBe(403);
    // A's role cannot be granted in B, and B's branch is not a scope in A.
    const wrongRole = await b.as('ada', '/platform/grants', { userId: fay, roleId: a.writer.id });
    expect(wrongRole.body.code).toBe('PLATFORM_ROLE_NOT_FOUND');
    expect((await a.as('ada', '/suite/touch', {}, `branch:${b.north.id}`)).status).toBe(404);
  });

  it('lets an API client act only through its grants, never on access itself', async () => {
    const o = await setup();
    const all = await o.ok('/platform/roles', { key: 'all', name: 'All', permissions: ['*'] });
    const made = await o.ok('/platform/api-clients', { name: 'Integration' });
    const client = made.client as { id: string; keyPrefix: string };
    const key = made.key as string;
    expect(key).toMatch(new RegExp(`^oc_${client.keyPrefix}_`));
    // Only a hash is stored: the secret appears nowhere in the client's row.
    const stored = await w.t.pool.query<{ row: string }>(
      `SELECT row_to_json(c)::text AS row FROM oc_platform.api_client c WHERE id = $1`,
      [client.id],
    );
    expect(stored.rows[0]?.row).not.toContain(parseApiKey(key)?.secret);
    // No grant yet: a valid key holds nothing.
    expect((await w.withKey(key, '/suite/touch', {})).status).toBe(403);
    await o.ok('/platform/grants', {
      clientId: client.id,
      roleId: o.writer.id,
      scopeId: o.north.id,
    });
    expect((await w.withKey(key, '/suite/touch', { branchId: o.north.id })).status).toBe(200);
    expect((await w.withKey(key, '/suite/touch', { branchId: o.south.id })).status).toBe(403);
    expect((await w.withKey(key, '/suite/reach', {})).body).toEqual([o.north.id]);
    // Even a role with `*` does not let a key manage access.
    await o.ok('/platform/grants', { clientId: client.id, roleId: all.id });
    expect((await w.withKey(key, '/suite/touch', { branchId: o.south.id })).status).toBe(200);
    for (const [path, body] of [
      ['/platform/api-clients', { name: 'Another' }],
      ['/platform/roles', { key: 'x', name: 'X', permissions: [] }],
      ['/platform/grants', { clientId: client.id, roleId: o.writer.id }],
      ['/platform/grants/list', {}],
    ] as const) {
      expect((await w.withKey(key, path, body)).status, path).toBe(403);
    }
    expect((await w.withKey(key, '/platform/scopes/list', {})).status).toBe(200);
    const me = await w.withKey(key, '/platform/access/me', {});
    expect(me.body.owner).toBe(false);
    expect(me.body.permissions).toContain('suite.write');
    expect(me.body.permissions).not.toContain('platform.grant.manage');
    expect(me.body.ignored).toContain('platform.client.manage');
    // A key works only in its own organization.
    const other = await setup();
    const elsewhere = await w.withKey(
      key,
      '/suite/touch',
      {},
      {
        'x-counterbook-organization': other.organizationId,
      },
    );
    expect(elsewhere.status).toBe(401);
    const foreign = await other.as('ada', '/platform/grants', {
      clientId: client.id,
      roleId: other.writer.id,
    });
    expect(foreign.body.code).toBe('PLATFORM_CLIENT_NOT_FOUND');
  });

  it('refuses rotated-away, revoked, expired, unknown and malformed keys', async () => {
    const o = await setup();
    const id = crypto.randomUUID();
    const made = await o.ok('/platform/api-clients', { id, name: 'Rotating' });
    const first = made.key as string;
    // A retry returns the client but never the key again.
    const again = await o.ok('/platform/api-clients', { id, name: 'Rotating' });
    expect(again.key).toBeNull();
    await o.ok('/platform/grants', { clientId: id, roleId: o.writer.id });
    expect((await w.withKey(first, '/suite/touch', {})).status).toBe(200);
    const rotated = await o.ok('/platform/api-clients/rotate', { clientId: id });
    const second = rotated.key as string;
    expect((await w.withKey(first, '/suite/touch', {})).status).toBe(401);
    expect((await w.withKey(second, '/suite/touch', {})).status).toBe(200);
    await o.ok('/platform/api-clients/revoke', { clientId: id });
    await o.ok('/platform/api-clients/revoke', { clientId: id });
    expect((await w.withKey(second, '/suite/touch', {})).status).toBe(401);
    expect(await o.ok('/platform/api-clients/list', {})).toEqual([]);
    const listed = (await o.ok('/platform/api-clients/list', {
      includeRevoked: true,
    })) as unknown as {
      id: string;
      revokedAt: string | null;
    }[];
    expect(listed.map((c) => c.id)).toEqual([id]);
    expect(listed[0]?.revokedAt).not.toBeNull();
    expect(JSON.stringify(listed)).not.toContain(parseApiKey(second)?.secret);
    // A revoked client cannot be granted anything either.
    const late = await o.as('ada', '/platform/grants', { clientId: id, roleId: o.writer.id });
    expect(late.body.code).toBe('PLATFORM_CLIENT_NOT_FOUND');

    const expired = await o.ok('/platform/api-clients', {
      name: 'Expired',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect((await w.withKey(expired.key as string, '/suite/touch', {})).status).toBe(401);
    // Checking a key is the system actor's job only, even for an owner.
    const ownerId = (await w.organization('ada')).ownerId;
    await expect(
      w.t.core.api.platform.verifyApiKey(
        { key: second },
        { actor: { type: 'user', userId: ownerId }, organizationId: o.organizationId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const forged = `oc_${(rotated.client as { keyPrefix: string }).keyPrefix}_${'A'.repeat(43)}`;
    for (const bad of [forged, 'oc_short_key', `oc_${'a'.repeat(12)}_${'B'.repeat(43)}`]) {
      expect((await w.withKey(bad, '/suite/touch', {})).status, bad).toBe(401);
    }
  });
});
