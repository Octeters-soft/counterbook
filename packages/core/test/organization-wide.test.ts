// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authorizerPoint, contribute, definePlugin, defineService } from '@counterbook/core';
import type { AuthorizationRequest } from '@counterbook/core';
import { createTestCore, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';

const seen: AuthorizationRequest[] = [];

const plugins = [
  definePlugin({
    id: 'admin',
    version: '0.0.0',
    services: {
      configure: defineService({
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        permission: 'admin.configure',
        kind: 'mutation',
        organizationWide: true,
        handler: () => Promise.resolve({ ok: true }),
      }),
      read: defineService({
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        permission: 'admin.read',
        kind: 'query',
        handler: () => Promise.resolve({ ok: true }),
      }),
    },
  }),
  definePlugin({
    id: 'spy-authorizer',
    version: '0.0.0',
    contributes: [
      contribute(authorizerPoint, {
        check: (request) => {
          seen.push(request);
          return Promise.resolve(true);
        },
      }),
    ],
  }),
] as const;

let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

describe('organizationWide services', () => {
  it('tells the authorizer when the permission must be held organization-wide', async () => {
    seen.length = 0;
    await t.core.api.admin.configure({}, testCallContext());
    await t.core.api.admin.read({}, testCallContext());
    expect(seen.map((r) => [r.service, r.organizationWide])).toEqual([
      ['admin.configure', true],
      ['admin.read', false],
    ]);
  });

  it('lists the flag with the services', () => {
    const byName = Object.fromEntries(t.core.services().map((s) => [s.name, s.organizationWide]));
    expect(byName).toMatchObject({ 'admin.configure': true, 'admin.read': false });
  });
});
