// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contribute, definePlugin } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { item } from '@counterbook/item';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import { covers, platform, roleTemplatesPoint, unknownPermissions } from '../src/index.js';
import { headerIdentity, USER_HEADER } from '../src/dev.js';

// The simple pathway, roles, grants and the Authorizer.
const identity = headerIdentity();
const plugins = [
  platform({ identity }),
  item(),
  definePlugin({
    id: 'platform-test',
    version: '0.0.0',
    dependsOn: { platform: '*', item: '*' },
    contributes: [
      contribute(roleTemplatesPoint, {
        key: 'cataloguer',
        name: 'Cataloguer',
        permissions: ['item.read', 'item.write'],
      }),
      contribute(roleTemplatesPoint, { key: 'broken', name: 'Broken', permissions: ['item.fly'] }),
    ],
  }),
] as const;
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

interface Org {
  readonly organizationId: string;
  readonly as: (userId: string) => CallContext;
  readonly system: CallContext;
}

/** A fresh organization whose owner is `owner`, recorded by the system actor. */
async function newOrg(owner = 'owner'): Promise<Org> {
  const organizationId = testOrganizationId();
  const system = { actor: systemActor('bootstrap'), organizationId };
  await t.core.api.platform.createOrganization({ ownerUserId: owner }, system);
  return {
    organizationId,
    system,
    as: (userId) => ({ actor: { type: 'user', userId }, organizationId }),
  };
}

const uom = { code: 'kg', name: 'Kilogram' };

describe('permission patterns', () => {
  it('matches exact permissions, plugin wildcards and the full wildcard', () => {
    expect(covers('item.write', 'item.write')).toBe(true);
    expect(covers('item.*', 'item.write')).toBe(true);
    expect(covers('item.*', 'itemx.write')).toBe(false);
    expect(covers('*', 'ledger.post')).toBe(true);
    expect(covers('item.read', 'item.write')).toBe(false);
    const catalogue = [
      { id: 'item.read', pluginId: 'item' },
      { id: 'item.write', pluginId: 'item' },
    ];
    expect(
      unknownPermissions(['item.read', 'item.*', '*', 'item.fly', 'nope.*'], catalogue),
    ).toEqual(['item.fly', 'nope.*']);
  });
});

describe('the simple pathway', () => {
  it('lets the owner do anything, refuses non-members and members without a grant', async () => {
    const org = await newOrg('alice');
    const api = t.core.api;
    expect(await api.item.createUnit(uom, org.as('alice'))).toMatchObject({ code: 'kg' });
    await expect(api.item.listUnits({}, org.as('stranger'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await api.platform.addMember({ userId: 'bob' }, org.as('alice'));
    await expect(api.item.listUnits({}, org.as('bob'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // Every member may read their own access.
    expect(await api.platform.myAccess({}, org.as('bob'))).toEqual({
      owner: false,
      permissions: [],
      scoped: [],
      ignored: [],
    });
    expect((await api.platform.myAccess({}, org.as('alice'))).owner).toBe(true);
    expect(await api.platform.listMembers({}, org.as('alice'))).toEqual([
      { userId: 'alice', owner: true },
      { userId: 'bob', owner: false },
    ]);
  });

  it('bootstraps an organization only as the system actor, once per owner', async () => {
    const org = await newOrg('carol');
    const api = t.core.api;
    expect(await api.platform.createOrganization({ ownerUserId: 'carol' }, org.system)).toEqual({
      userId: 'carol',
      owner: true,
    });
    await expect(
      api.platform.createOrganization({ ownerUserId: 'dave' }, org.system),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = testOrganizationId();
    await expect(
      api.platform.createOrganization(
        { ownerUserId: 'carol' },
        { actor: { type: 'user', userId: 'carol' }, organizationId: other },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Even the owner of an organization cannot call the bootstrap service.
    await expect(
      api.platform.createOrganization({ ownerUserId: 'carol' }, org.as('carol')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('removes a member with their grants, never the owner, and moves ownership', async () => {
    const org = await newOrg('erin');
    const api = t.core.api;
    await api.platform.addMember({ userId: 'frank' }, org.as('erin'));
    const reader = await api.platform.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      org.as('erin'),
    );
    await api.platform.grant({ userId: 'frank', roleId: reader.id }, org.as('erin'));
    expect(await api.item.listUnits({}, org.as('frank'))).toEqual([]);
    await expect(
      api.platform.removeMember({ userId: 'erin' }, org.as('erin')),
    ).rejects.toMatchObject({ code: 'PLATFORM_MEMBER_INVALID', params: { reason: 'owner' } });
    expect(await api.platform.removeMember({ userId: 'frank' }, org.as('erin'))).toEqual({
      userId: 'frank',
      grants: 1,
    });
    // Access ends on the next call, and adding the user back restores nothing.
    await expect(api.item.listUnits({}, org.as('frank'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await api.platform.addMember({ userId: 'frank' }, org.as('erin'));
    expect(await api.platform.listGrants({ userId: 'frank' }, org.as('erin'))).toEqual([]);

    // A manager who is not the owner cannot take ownership.
    const admin = await api.platform.createRole(
      { key: 'admin', name: 'Admin', permissions: ['platform.*'] },
      org.as('erin'),
    );
    await api.platform.grant({ userId: 'frank', roleId: admin.id }, org.as('erin'));
    await expect(
      api.platform.transferOwnership({ userId: 'frank' }, org.as('frank')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await api.platform.transferOwnership({ userId: 'frank' }, org.as('erin'));
    expect(await api.platform.listMembers({}, org.as('frank'))).toEqual([
      { userId: 'erin', owner: false },
      { userId: 'frank', owner: true },
    ]);
  });
});

describe('roles and grants', () => {
  it('validates role permissions against the installed plugins', async () => {
    const org = await newOrg();
    const api = t.core.api;
    await expect(
      api.platform.createRole(
        { key: 'typo', name: 'Typo', permissions: ['item.raed', 'ledger.*'] },
        org.as('owner'),
      ),
    ).rejects.toMatchObject({
      code: 'PLATFORM_PERMISSION_UNKNOWN',
      params: { permissions: ['item.raed', 'ledger.*'] },
    });
    const all = await api.platform.createRole(
      { key: 'items', name: 'Items', permissions: ['item.*'] },
      org.as('owner'),
    );
    expect(all.unknown).toEqual([]);
    await expect(
      api.platform.createRole({ key: 'items', name: 'Again', permissions: [] }, org.as('owner')),
    ).rejects.toMatchObject({ code: 'CONFLICT', params: { reason: 'role key' } });
    const catalogue = await api.platform.listPermissions({}, org.as('owner'));
    expect(catalogue.map((p) => p.id)).toContain('item.write');
    expect(catalogue.find((p) => p.id === 'platform.grant.manage')).toMatchObject({
      pluginId: 'platform',
    });
  });

  it('replays a role by client id and refuses the id with other content', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const input = {
      id: '0193a6f0-0000-7000-8000-000000000001',
      key: 'viewer',
      name: 'Viewer',
      permissions: ['item.read'],
    };
    const first = await api.platform.createRole(input, org.as('owner'));
    expect(await api.platform.createRole(input, org.as('owner'))).toEqual(first);
    await expect(
      api.platform.createRole({ ...input, name: 'Other' }, org.as('owner')),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('grants a role, takes effect at once, and stops at once when revoked', async () => {
    const org = await newOrg();
    const api = t.core.api;
    await api.platform.addMember({ userId: 'gus' }, org.as('owner'));
    const role = await api.platform.createRole(
      { key: 'cataloguer', name: 'Cataloguer', permissions: ['item.read', 'item.write'] },
      org.as('owner'),
    );
    const g = await api.platform.grant({ userId: 'gus', roleId: role.id }, org.as('owner'));
    expect(await api.platform.grant({ userId: 'gus', roleId: role.id }, org.as('owner'))).toEqual(
      g,
    );
    expect(await api.item.listUnits({}, org.as('gus'))).toEqual([]);
    // item.configure is not in the role.
    await expect(api.item.createUnit(uom, org.as('gus'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await api.platform.myAccess({}, org.as('gus'))).toMatchObject({
      permissions: ['item.read', 'item.write'],
    });

    await api.platform.revoke({ grantId: g.id }, org.as('owner'));
    await api.platform.revoke({ grantId: g.id }, org.as('owner'));
    await expect(api.item.listUnits({}, org.as('gus'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('refuses to grant a non-member or a role the granter does not fully hold', async () => {
    const org = await newOrg();
    const api = t.core.api;
    await api.platform.addMember({ userId: 'hana' }, org.as('owner'));
    await api.platform.addMember({ userId: 'ivan' }, org.as('owner'));
    const lead = await api.platform.createRole(
      { key: 'lead', name: 'Lead', permissions: ['item.read', 'platform.grant.manage'] },
      org.as('owner'),
    );
    const writer = await api.platform.createRole(
      { key: 'writer', name: 'Writer', permissions: ['item.read', 'item.write'] },
      org.as('owner'),
    );
    const reader = await api.platform.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      org.as('owner'),
    );
    await api.platform.grant({ userId: 'hana', roleId: lead.id }, org.as('owner'));
    await expect(
      api.platform.grant({ userId: 'nobody', roleId: reader.id }, org.as('hana')),
    ).rejects.toMatchObject({ code: 'PLATFORM_NOT_MEMBER' });
    await expect(
      api.platform.grant({ userId: 'ivan', roleId: writer.id }, org.as('hana')),
    ).rejects.toMatchObject({
      code: 'PLATFORM_GRANT_ESCALATION',
      params: { permissions: ['item.write'] },
    });
    // Hana holds everything in `reader`, so she may hand it on; she cannot grant herself more.
    await api.platform.grant({ userId: 'ivan', roleId: reader.id }, org.as('hana'));
    await expect(
      api.platform.grant({ userId: 'hana', roleId: writer.id }, org.as('hana')),
    ).rejects.toMatchObject({ code: 'PLATFORM_GRANT_ESCALATION' });
  });

  it('refuses to widen a role beyond what the editor holds, and to delete a granted role', async () => {
    const org = await newOrg();
    const api = t.core.api;
    await api.platform.addMember({ userId: 'jo' }, org.as('owner'));
    const editor = await api.platform.createRole(
      { key: 'editor', name: 'Editor', permissions: ['platform.role.manage', 'item.read'] },
      org.as('owner'),
    );
    await api.platform.grant({ userId: 'jo', roleId: editor.id }, org.as('owner'));
    await expect(
      api.platform.updateRole(
        { roleId: editor.id, permissions: ['platform.role.manage', 'item.*'] },
        org.as('jo'),
      ),
    ).rejects.toMatchObject({ code: 'PLATFORM_GRANT_ESCALATION' });
    // Narrowing is always allowed.
    const narrowed = await api.platform.updateRole(
      { roleId: editor.id, permissions: ['platform.role.manage'], name: 'Role editor' },
      org.as('jo'),
    );
    expect(narrowed).toMatchObject({ name: 'Role editor', permissions: ['platform.role.manage'] });
    await expect(api.item.listUnits({}, org.as('jo'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      api.platform.deleteRole({ roleId: editor.id }, org.as('owner')),
    ).rejects.toMatchObject({ code: 'PLATFORM_ROLE_IN_USE', params: { grants: 1 } });
  });

  it('installs role templates once, keeping later edits, and refuses broken ones', async () => {
    const org = await newOrg();
    const api = t.core.api;
    const [installed] = await api.platform.installRoleTemplates(
      { keys: ['cataloguer'] },
      org.as('owner'),
    );
    expect(installed).toMatchObject({
      key: 'cataloguer',
      permissions: ['item.read', 'item.write'],
    });
    await api.platform.updateRole(
      { roleId: installed?.id ?? '', permissions: ['item.read'] },
      org.as('owner'),
    );
    const [again] = await api.platform.installRoleTemplates(
      { keys: ['cataloguer'] },
      org.as('owner'),
    );
    expect(again?.permissions).toEqual(['item.read']);
    await expect(
      api.platform.installRoleTemplates({ keys: ['broken'] }, org.as('owner')),
    ).rejects.toMatchObject({ code: 'PLATFORM_PERMISSION_UNKNOWN' });
    await expect(
      api.platform.installRoleTemplates({ keys: ['missing'] }, org.as('owner')),
    ).rejects.toMatchObject({ code: 'PLATFORM_ROLE_NOT_FOUND' });
  });
});

describe('isolation', () => {
  it('keeps members, roles and grants to their own organization', async () => {
    const a = await newOrg('ann');
    const b = await newOrg('ben');
    const api = t.core.api;
    const role = await api.platform.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      a.as('ann'),
    );
    await api.item.createUnit(uom, a.as('ann'));
    // The owner of B is a stranger in A.
    await expect(api.item.listUnits({}, a.as('ben'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(api.platform.listRoles({}, a.as('ben'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // In B, A's role does not exist, and A's users are not members.
    await expect(
      api.platform.grant({ userId: 'ben', roleId: role.id }, b.as('ben')),
    ).rejects.toMatchObject({ code: 'PLATFORM_ROLE_NOT_FOUND' });
    await expect(
      api.platform.updateRole({ roleId: role.id, name: 'Mine' }, b.as('ben')),
    ).rejects.toMatchObject({ code: 'PLATFORM_ROLE_NOT_FOUND' });
    await expect(api.platform.deleteRole({ roleId: role.id }, b.as('ben'))).rejects.toMatchObject({
      code: 'PLATFORM_ROLE_NOT_FOUND',
    });
    expect(await api.platform.listRoles({}, b.as('ben'))).toEqual([]);
    expect(await api.platform.listMembers({}, b.as('ben'))).toEqual([
      { userId: 'ben', owner: true },
    ]);
    await expect(api.platform.removeMember({ userId: 'ann' }, b.as('ben'))).rejects.toMatchObject({
      code: 'PLATFORM_NOT_MEMBER',
    });
    const [g] = await t.db
      .execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM cb_platform.role WHERE organization_id = ${a.organizationId}`,
      )
      .then((r) => r.rows);
    expect(g).toEqual({ n: 1 });
  });
});

describe('over HTTP', () => {
  async function call(path: string, body: unknown, headers: Record<string, string>) {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('resolves the user and the organization from headers, and checks membership', async () => {
    const org = await newOrg('lee');
    const lee = { [USER_HEADER]: 'lee', 'x-counterbook-organization': org.organizationId };
    expect((await call('/item/units', uom, lee)).status).toBe(200);
    expect((await call('/item/units/list', {}, { ...lee, [USER_HEADER]: 'mallory' })).status).toBe(
      403,
    );
    expect(
      (await call('/item/units/list', {}, { 'x-counterbook-organization': org.organizationId }))
        .status,
    ).toBe(401);
    const me = await call('/platform/access/me', {}, lee);
    expect(me.body).toMatchObject({ owner: true });
  });
});
