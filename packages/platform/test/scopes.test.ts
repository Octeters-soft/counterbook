// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contribute, defineService, definePlugin } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { item } from '@counterbook/item';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { z } from 'zod';
import { platform, reachableScopes, requireScope, scopeTypesPoint } from '../src/index.js';
import { headerIdentity } from '../src/dev.js';

// Scopes, the closure table, scoped grants and the two service helpers.
const scoped = definePlugin({
  id: 'scoped-test',
  version: '0.0.0',
  dependsOn: { platform: '*' },
  services: {
    /** Stands for a service that writes an entity at a scope. */
    touch: defineService({
      input: z.object({ scopeId: z.string() }),
      output: z.object({ ok: z.literal(true) }),
      permission: 'scoped-test.write',
      kind: 'mutation',
      async handler(input, ctx) {
        await requireScope(ctx, 'scoped-test.write', input.scopeId);
        return { ok: true as const };
      },
    }),
    reach: defineService({
      input: z.object({}),
      output: z.union([z.literal('all'), z.array(z.string())]),
      permission: 'scoped-test.write',
      kind: 'query',
      async handler(_input, ctx) {
        const r = await reachableScopes(ctx, 'scoped-test.write');
        return r === 'all' ? 'all' : [...r].sort();
      },
    }),
  },
  permissions: [{ id: 'scoped-test.write' }],
  contributes: [
    contribute(scopeTypesPoint, { type: 'region', parents: [] }),
    contribute(scopeTypesPoint, { type: 'branch', parents: ['region'] }),
    contribute(scopeTypesPoint, { type: 'desk', parents: ['branch'] }),
    contribute(scopeTypesPoint, { type: 'root', parents: [] }),
    contribute(scopeTypesPoint, { type: 'node', parents: ['root', 'node'] }),
  ],
});

const plugins = [platform({ identity: headerIdentity() }), item(), scoped] as const;
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

async function newOrg() {
  const organizationId = testOrganizationId();
  await t.core.api.platform.createOrganization(
    { ownerUserId: 'owner' },
    { actor: systemActor('bootstrap'), organizationId },
  );
  const as = (userId: string, scopes: { type: string; id: string }[] = []): CallContext => ({
    actor: { type: 'user', userId },
    organizationId,
    scopes,
  });
  return { organizationId, as, owner: as('owner') };
}

/** Region R with branches A and B; desk A1 under A. */
async function tree() {
  const org = await newOrg();
  const p = t.core.api.platform;
  const r = await p.createScope({ type: 'region', code: 'R', name: 'Region' }, org.owner);
  const a = await p.createScope(
    { type: 'branch', code: 'A', name: 'A', parentId: r.id },
    org.owner,
  );
  const b = await p.createScope(
    { type: 'branch', code: 'B', name: 'B', parentId: r.id },
    org.owner,
  );
  const a1 = await p.createScope(
    { type: 'desk', code: 'A1', name: 'A1', parentId: a.id },
    org.owner,
  );
  return { ...org, r, a, b, a1 };
}

describe('scopes', () => {
  it('follows the declared parent types, codes and client ids', async () => {
    const org = await newOrg();
    const p = t.core.api.platform;
    await expect(
      p.createScope({ type: 'branch', code: 'A', name: 'A' }, org.owner),
    ).rejects.toMatchObject({
      code: 'PLATFORM_SCOPE_INVALID',
      params: { reason: 'parent_required' },
    });
    await expect(
      p.createScope({ type: 'galaxy', code: 'X', name: 'X' }, org.owner),
    ).rejects.toMatchObject({ code: 'PLATFORM_SCOPE_TYPE_UNKNOWN' });
    const r = await p.createScope({ type: 'region', code: 'R', name: 'R' }, org.owner);
    await expect(
      p.createScope({ type: 'desk', code: 'D', name: 'D', parentId: r.id }, org.owner),
    ).rejects.toMatchObject({ params: { reason: 'parent_type:region' } });
    await expect(
      p.createScope({ type: 'region', code: 'R', name: 'Again' }, org.owner),
    ).rejects.toMatchObject({ code: 'CONFLICT', params: { reason: 'scope code' } });
    const input = {
      id: '0193a6f0-0000-7000-8000-0000000000aa',
      type: 'branch',
      code: 'A',
      name: 'A',
      parentId: r.id,
    };
    const a = await p.createScope(input, org.owner);
    expect(await p.createScope(input, org.owner)).toEqual(a);
    await expect(p.createScope({ ...input, name: 'Other' }, org.owner)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect((await p.listScopes({ under: r.id }, org.owner)).map((s) => s.code)).toEqual(['A']);
  });

  it('covers a scope and everything under it, never its parent or siblings', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    await p.addMember({ userId: 'ana' }, s.owner);
    const reader = await p.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read', 'scoped-test.write'] },
      s.owner,
    );
    await p.grant({ userId: 'ana', roleId: reader.id, scopeId: s.a.id }, s.owner);
    const list = (scopes: { type: string; id: string }[]) =>
      t.core.api.item.listUnits({}, s.as('ana', scopes));
    expect(await list([{ type: 'branch', id: s.a.id }])).toEqual([]);
    expect(await list([{ type: 'desk', id: s.a1.id }])).toEqual([]);
    // A call that names no scope needs the permission anywhere; the service narrows.
    expect(await list([])).toEqual([]);
    await expect(list([{ type: 'branch', id: s.b.id }])).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(list([{ type: 'region', id: s.r.id }])).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // Every named scope must be covered.
    await expect(
      list([
        { type: 'branch', id: s.a.id },
        { type: 'branch', id: s.b.id },
      ]),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The type must match, and another organization's scope is not confirmed to exist.
    await expect(list([{ type: 'desk', id: s.a.id }])).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const other = await tree();
    await expect(list([{ type: 'branch', id: other.a.id }])).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('checks the real scope inside a service, and lists what the actor reaches', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    const api = t.core.api['scoped-test'];
    await p.addMember({ userId: 'ben' }, s.owner);
    const writer = await p.createRole(
      { key: 'writer', name: 'Writer', permissions: ['scoped-test.write'] },
      s.owner,
    );
    await p.grant({ userId: 'ben', roleId: writer.id, scopeId: s.a.id }, s.owner);
    expect(await api.touch({ scopeId: s.a1.id }, s.as('ben'))).toEqual({ ok: true });
    // The caller named no scope, so only the entity's own scope can stop the write.
    await expect(api.touch({ scopeId: s.b.id }, s.as('ben'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(api.touch({ scopeId: 'nope' }, s.as('ben'))).rejects.toMatchObject({
      code: 'PLATFORM_SCOPE_NOT_FOUND',
    });
    expect(await api.reach({}, s.as('ben'))).toEqual([s.a.id, s.a1.id].sort());
    expect(await api.reach({}, s.owner)).toBe('all');
    // An inactive scope refuses new work, even for the owner, and new grants.
    await p.updateScope({ scopeId: s.a1.id, active: false }, s.owner);
    await expect(api.touch({ scopeId: s.a1.id }, s.owner)).rejects.toMatchObject({
      code: 'PLATFORM_SCOPE_INACTIVE',
    });
    await expect(
      p.grant({ userId: 'ben', roleId: writer.id, scopeId: s.a1.id }, s.owner),
    ).rejects.toMatchObject({ code: 'PLATFORM_SCOPE_INACTIVE' });
  });

  it('lets a scoped manager grant only at their scope or below, and only what they hold', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    await p.addMember({ userId: 'cy' }, s.owner);
    await p.addMember({ userId: 'di' }, s.owner);
    const manager = await p.createRole(
      { key: 'manager', name: 'Manager', permissions: ['platform.grant.manage', 'item.read'] },
      s.owner,
    );
    const reader = await p.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      s.owner,
    );
    await p.grant({ userId: 'cy', roleId: manager.id, scopeId: s.a.id }, s.owner);
    const cy = s.as('cy', [{ type: 'branch', id: s.a.id }]);
    expect(await p.grant({ userId: 'di', roleId: reader.id, scopeId: s.a1.id }, cy)).toMatchObject({
      scopeId: s.a1.id,
      roleKey: 'reader',
    });
    // Grants are administered where they are: not at a sibling branch, not organization-wide.
    await expect(
      p.grant({ userId: 'di', roleId: reader.id, scopeId: s.b.id }, cy),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(p.grant({ userId: 'di', roleId: reader.id }, cy)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // Inside their branch, still only what they hold.
    const writer = await p.createRole(
      { key: 'writer', name: 'Writer', permissions: ['item.write'] },
      s.owner,
    );
    await expect(
      p.grant({ userId: 'di', roleId: writer.id, scopeId: s.a1.id }, cy),
    ).rejects.toMatchObject({ code: 'PLATFORM_GRANT_ESCALATION' });
    expect(await p.listGrants({ scopeId: s.a1.id }, s.owner)).toHaveLength(1);
  });

  it('lets a scoped manager revoke and list only the grants at their scope or below', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    for (const userId of ['cy', 'di', 'ed']) await p.addMember({ userId }, s.owner);
    const manager = await p.createRole(
      {
        key: 'manager',
        name: 'Manager',
        permissions: ['platform.grant.manage', 'platform.access.read'],
      },
      s.owner,
    );
    const reader = await p.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      s.owner,
    );
    const own = await p.grant({ userId: 'cy', roleId: manager.id, scopeId: s.a.id }, s.owner);
    const atDesk = await p.grant({ userId: 'di', roleId: reader.id, scopeId: s.a1.id }, s.owner);
    const atB = await p.grant({ userId: 'di', roleId: reader.id, scopeId: s.b.id }, s.owner);
    const orgWide = await p.grant({ userId: 'ed', roleId: reader.id }, s.owner);
    const cy = s.as('cy');

    const listed = await p.listGrants({}, cy);
    expect(listed.map((g) => g.id).sort()).toEqual([own.id, atDesk.id].sort());

    await expect(p.revoke({ grantId: orgWide.id }, cy)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(p.revoke({ grantId: atB.id }, cy)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await p.revoke({ grantId: atDesk.id }, cy)).toEqual({ ok: true });
    expect(await p.revoke({ grantId: atDesk.id }, cy)).toEqual({ ok: true });
    const left = await p.listGrants({}, s.owner);
    expect(left.map((g) => g.id).sort()).toEqual([own.id, atB.id, orgWide.id].sort());
  });

  it('marks exactly the organization administration services as organization-wide', () => {
    const flagged = t.core
      .services()
      .filter((x) => x.pluginId === 'platform' && x.organizationWide)
      .map((x) => x.key)
      .sort();
    expect(flagged).toEqual(
      [
        'addMember',
        'removeMember',
        'transferOwnership',
        'createRole',
        'updateRole',
        'deleteRole',
        'installRoleTemplates',
        'createApiClient',
        'rotateApiKey',
        'revokeApiClient',
        'listApiClients',
        'createScope',
        'updateScope',
        'moveScope',
        'piiKeyStatus',
        'rekeyPii',
        'createApprovalRule',
        'updateApprovalRule',
        'deactivateApprovalRule',
        'listApprovalRules',
        'previewApprovalRule',
        'listApprovalRequests',
        'escalateApprovals',
      ].sort(),
    );
  });

  it('keeps organization administration from a scoped grant, named scope or not', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    await p.addMember({ userId: 'cy' }, s.owner);
    const admin = await p.createRole(
      {
        key: 'admin',
        name: 'Admin',
        permissions: ['platform.scope.manage', 'platform.role.manage', 'platform.member.manage'],
      },
      s.owner,
    );
    await p.grant({ userId: 'cy', roleId: admin.id, scopeId: s.a.id }, s.owner);
    for (const cy of [s.as('cy'), s.as('cy', [{ type: 'branch', id: s.a.id }])]) {
      await expect(p.moveScope({ scopeId: s.b.id, parentId: s.r.id }, cy)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(p.updateRole({ roleId: admin.id, permissions: [] }, cy)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(p.addMember({ userId: 'zed' }, cy)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await p.grant({ userId: 'cy', roleId: admin.id }, s.owner);
    expect(await p.addMember({ userId: 'zed' }, s.as('cy'))).toMatchObject({ userId: 'zed' });
  });

  it('moves a scope with its subtree, refusing cycles, and access follows', async () => {
    const s = await tree();
    const p = t.core.api.platform;
    await p.addMember({ userId: 'ed' }, s.owner);
    const reader = await p.createRole(
      { key: 'reader', name: 'Reader', permissions: ['item.read'] },
      s.owner,
    );
    await p.grant({ userId: 'ed', roleId: reader.id, scopeId: s.b.id }, s.owner);
    const atDesk = s.as('ed', [{ type: 'desk', id: s.a1.id }]);
    await expect(t.core.api.item.listUnits({}, atDesk)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await p.moveScope({ scopeId: s.a1.id, parentId: s.b.id }, s.owner);
    expect(await t.core.api.item.listUnits({}, atDesk)).toEqual([]);
    await expect(p.moveScope({ scopeId: s.a.id, parentId: null }, s.owner)).rejects.toMatchObject({
      params: { reason: 'parent_required' },
    });
    // A branch cannot go under its own desk (the type forbids it anyway); nodes test cycles.
    const root = await p.createScope({ type: 'root', code: 'T', name: 'T' }, s.owner);
    const n1 = await p.createScope(
      { type: 'node', code: 'N1', name: 'N1', parentId: root.id },
      s.owner,
    );
    const n2 = await p.createScope(
      { type: 'node', code: 'N2', name: 'N2', parentId: n1.id },
      s.owner,
    );
    await expect(p.moveScope({ scopeId: n1.id, parentId: n2.id }, s.owner)).rejects.toMatchObject({
      params: { reason: 'cycle' },
    });
  });

  it('keeps the closure equal to the parent chains under random moves (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat(), { minLength: 1, maxLength: 7 }),
        fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 8 }),
        async (parents, moves) => {
          const org = await newOrg();
          const p = t.core.api.platform;
          const root = await p.createScope({ type: 'root', code: 'ROOT', name: 'Root' }, org.owner);
          const ids = [root.id];
          for (const [i, pick] of parents.entries()) {
            const parentId = ids[pick % ids.length] as string;
            const n = await p.createScope(
              { type: 'node', code: `N${String(i)}`, name: `N${String(i)}`, parentId },
              org.owner,
            );
            ids.push(n.id);
          }
          for (const [from, to] of moves) {
            const scopeId = ids[1 + (from % (ids.length - 1))] as string;
            const parentId = ids[to % ids.length] as string;
            await p.moveScope({ scopeId, parentId }, org.owner).catch((e: unknown) => {
              if ((e as { params?: { reason?: string } }).params?.reason !== 'cycle') throw e;
            });
          }
          const scopes = await p.listScopes({}, org.owner);
          const parentOf = new Map(scopes.map((x) => [x.id, x.parentId]));
          const expected: string[] = [];
          for (const x of scopes) {
            let depth = 0;
            let at: string | null | undefined = x.id;
            while (at) {
              expected.push(`${at}>${x.id}:${String(depth)}`);
              at = parentOf.get(at);
              depth += 1;
            }
          }
          const rows = await t.db.execute<{ a: string; d: string; depth: number }>(
            sql`SELECT ancestor_id AS a, descendant_id AS d, depth FROM cb_platform.scope_hierarchy
                 WHERE organization_id = ${org.organizationId}`,
          );
          const actual = rows.rows.map((r) => `${r.a}>${r.d}:${String(r.depth)}`);
          expect(actual.sort()).toEqual(expected.sort());
        },
      ),
      { numRuns: 25 },
    );
  });
});
