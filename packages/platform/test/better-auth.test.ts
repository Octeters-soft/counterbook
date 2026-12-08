// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BetterAuthLike } from '@counterbook/core';
import { systemActor } from '@counterbook/test-utils';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { betterAuthIdentity, splitRoles } from '../src/better-auth.js';
import type { BetterAuthMemberTable } from '../src/better-auth.js';
import { betterAuthWorld } from './pathways.js';
import type { BetterAuthWorld } from './pathways.js';

// What only the better-auth pathway does.
let w: BetterAuthWorld;
beforeAll(async () => {
  w = await betterAuthWorld({ roleMap: { admin: 'administrator', member: ['staff', 'reader'] } });
});
afterAll(async () => {
  await w.close();
});

describe('the better-auth pathway', () => {
  it('reads several roles from one column', () => {
    expect(splitRoles('member, admin,,owner')).toEqual(['member', 'admin', 'owner']);
    expect(splitRoles(null)).toEqual([]);
  });

  it('refuses a member table without the columns it reads', () => {
    const auth: BetterAuthLike = { api: { getSession: () => Promise.resolve(null) } };
    const bad = pgTable('member', { id: text('id'), userId: text('userId') });
    expect(() =>
      betterAuthIdentity({ auth, memberTable: bad as unknown as BetterAuthMemberTable }),
    ).toThrow(/no 'organizationId' column/);
  });

  it('maps better-auth roles to counterbook roles, and a role change applies at once', async () => {
    const { organizationId } = await w.organization('ada');
    const as = (name: string, path: string, body: unknown) =>
      w.call(name, path, body, { organizationId });
    const created = await as('ada', '/platform/roles', {
      key: 'administrator',
      name: 'Administrator',
      permissions: ['suite.*'],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    await as('ada', '/platform/roles', {
      key: 'reader',
      name: 'Reader',
      permissions: ['suite.read'],
    });
    // `member` maps to staff (no such role: nothing) and reader.
    await w.addMember(organizationId, 'ada', 'bob', 'member');
    expect((await as('bob', '/suite/reach', {})).body).toBe('all');
    expect((await as('bob', '/suite/touch', {})).status).toBe(403);
    expect((await as('bob', '/platform/access/me', {})).body).toMatchObject({
      owner: false,
      permissions: ['suite.read'],
    });
    await w.setRole(organizationId, 'ada', 'bob', 'member,admin');
    expect((await as('bob', '/suite/touch', {})).status).toBe(200);
    await w.setRole(organizationId, 'ada', 'bob', 'member');
    expect((await as('bob', '/suite/touch', {})).status).toBe(403);
    // A better-auth owner holds everything, without any counterbook role.
    await w.setRole(organizationId, 'ada', 'bob', 'owner');
    expect((await as('bob', '/platform/access/me', {})).body).toMatchObject({ owner: true });
  });

  it('takes the organization from the session when no header names one', async () => {
    const first = await w.organization('cleo');
    const second = await w.organization('cleo');
    const active = await w.auth.api.setActiveOrganization({
      body: { organizationId: first.organizationId },
      headers: new Headers({ cookie: await w.cookie('cleo') }),
    });
    expect(active?.id).toBe(first.organizationId);
    const made = await w.call('cleo', '/platform/roles', {
      key: 'in-first',
      name: 'First',
      permissions: [],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const inFirst = await w.call(
      'cleo',
      '/platform/roles/list',
      {},
      {
        organizationId: first.organizationId,
      },
    );
    expect((inFirst.body as unknown as { key: string }[]).map((r) => r.key)).toEqual(['in-first']);
    const inSecond = await w.call(
      'cleo',
      '/platform/roles/list',
      {},
      {
        organizationId: second.organizationId,
      },
    );
    expect(inSecond.body).toEqual([]);
    // A header naming an organization cleo is not in is refused.
    const foreign = await w.organization('dora');
    const r = await w.call(
      'cleo',
      '/platform/roles/list',
      {},
      {
        organizationId: foreign.organizationId,
      },
    );
    expect(r.status).toBe(403);
  });

  it('leaves members to better-auth and grants only to its members', async () => {
    const { organizationId } = await w.organization('ada');
    const as = (path: string, body: unknown) => w.call('ada', path, body, { organizationId });
    expect((await as('/platform/members', { userId: 'someone' })).body.code).toBe(
      'PLATFORM_MEMBERS_EXTERNAL',
    );
    await expect(
      w.t.core.api.platform.createOrganization(
        { ownerUserId: 'x' },
        { actor: systemActor('sign-up'), organizationId },
      ),
    ).rejects.toMatchObject({ code: 'PLATFORM_MEMBERS_EXTERNAL' });
    const role = await as('/platform/roles', { key: 'r', name: 'R', permissions: ['suite.read'] });
    const outsider = await w
      .cookie('erin')
      .then(() =>
        w.t.pool.query<{ id: string }>(`SELECT id FROM "user" WHERE name = 'erin' LIMIT 1`),
      );
    const erinId = outsider.rows[0]?.id as string;
    const refused = await as('/platform/grants', { userId: erinId, roleId: role.body.id });
    expect(refused.body.code).toBe('PLATFORM_NOT_MEMBER');
  });
});
