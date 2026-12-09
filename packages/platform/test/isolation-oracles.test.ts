// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineService, definePlugin, contribute, uuidv7 } from '@counterbook/core';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { isolationCases, tenantIsolationSweep } from '@counterbook/test-utils/isolation';
import type { IsolationReport } from '@counterbook/test-utils/isolation';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { platform, scopeTypesPoint } from '../src/index.js';
import { apiClient, role, scope } from '../src/schema.js';
import { headerIdentity } from '../src/dev.js';

// The suite must catch what it claims to: one deliberate bug per oracle.
const leaky = definePlugin({
  id: 'leaky',
  version: '0.0.0',
  dependsOn: { platform: '*' },
  services: {
    /** Reads a role by id with no organization filter and returns the whole row. */
    peekRole: defineService({
      input: z.object({ roleId: z.uuid() }),
      output: z.unknown(),
      permission: 'leaky.read',
      kind: 'query',
      async handler(input, ctx) {
        const [row] = await ctx.tx.select().from(role).where(eq(role.id, input.roleId));
        return row ?? null;
      },
    }),
    /** Renames a scope by id with no organization filter. */
    renameScope: defineService({
      input: z.object({ scopeId: z.uuid(), name: z.string() }),
      output: z.object({ ok: z.boolean() }),
      permission: 'leaky.write',
      kind: 'mutation',
      async handler(input, ctx) {
        await ctx.tx.update(scope).set({ name: input.name }).where(eq(scope.id, input.scopeId));
        return { ok: true };
      },
    }),
    /** Stores a reference to whatever scope id it is given, unchecked, in B's own rows. */
    noteScope: defineService({
      input: z.object({ scopeId: z.uuid() }),
      output: z.object({ ok: z.boolean() }),
      permission: 'leaky.write',
      kind: 'mutation',
      async handler(input, ctx) {
        await ctx.tx.execute(sql`
          INSERT INTO cb_core.personal_data_erasure (id, organization_id, subject_type, subject_id, actor, erased_fields, call_id)
          VALUES (${uuidv7()}, ${ctx.organizationId}, 'leaky', ${input.scopeId}, '{}'::jsonb, 0, ${ctx.callId})`);
        return { ok: true };
      },
    }),
    /** A create whose client-id replay forgets to compare the organization. */
    createApiClient: defineService({
      input: z.object({ id: z.uuid(), name: z.string() }),
      output: z.object({ id: z.string(), name: z.string() }),
      permission: 'leaky.write',
      kind: 'mutation',
      async handler(input, ctx) {
        const [done] = await ctx.tx.select().from(apiClient).where(eq(apiClient.id, input.id));
        if (done) return { id: done.id, name: done.name };
        return { id: input.id, name: input.name };
      },
    }),
    /** An input no generator can satisfy. */
    strict: defineService({
      input: z.object({ code: z.string().regex(/^Q{7}$/) }),
      output: z.object({ ok: z.boolean() }),
      permission: 'leaky.read',
      kind: 'query',
      handler: () => Promise.resolve({ ok: true }),
    }),
    /** Writes at any scope without checking the entity's real scope. */
    touchAnywhere: defineService({
      input: z.object({ scopeId: z.uuid() }),
      output: z.object({ ok: z.boolean() }),
      permission: 'leaky.write',
      kind: 'mutation',
      handler: () => Promise.resolve({ ok: true }),
    }),
  },
  permissions: [{ id: 'leaky.read' }, { id: 'leaky.write' }],
  contributes: [contribute(scopeTypesPoint, { type: 'branch', parents: [] })],
});

const plugins = [platform({ identity: headerIdentity() }), leaky] as const;
let t: TestCore<typeof plugins>;
let report: IsolationReport;

beforeAll(async () => {
  t = await createTestCore({ plugins });
  let south = '';
  report = await tenantIsolationSweep({
    core: t.core,
    pool: t.pool,
    organization: async (label) => {
      const organizationId = testOrganizationId();
      const userId = `owner-${label}-${organizationId}`;
      await t.core.api.platform.createOrganization(
        { ownerUserId: userId },
        { actor: systemActor('sign-up'), organizationId },
      );
      return { organizationId, actor: { type: 'user', userId } };
    },
    seed: async (a) => {
      const ctx = { actor: a.actor, organizationId: a.organizationId };
      await t.core.api.platform.createRole({ key: 'r', name: 'R', permissions: [] }, ctx);
      await t.core.api.platform.createScope({ type: 'branch', code: 'N', name: 'North' }, ctx);
      south = (
        await t.core.api.platform.createScope({ type: 'branch', code: 'S', name: 'South' }, ctx)
      ).id;
      await t.core.api.platform.createApiClient({ name: 'A client' }, ctx);
    },
    include: (s) => s.pluginId === 'leaky',
    cases: isolationCases('leaky', {
      touchAnywhere: {
        crossScope: (a) => ({
          permission: 'leaky.write',
          allowedScopeId: a.ids('scope').find((id) => id !== south) as string,
          input: { scopeId: south },
        }),
      },
    }),
  });
});
afterAll(async () => {
  await t.close();
});

function found(service: string, oracle: string): boolean {
  return report.failures.some((f) => f.service === service && f.oracle === oracle);
}

describe('the isolation suite catches', () => {
  it('a read that returns another organization’s row', () => {
    expect(found('leaky.peekRole', 'returned')).toBe(true);
  });
  it('a write that changes another organization’s row', () => {
    expect(found('leaky.renameScope', 'unchanged')).toBe(true);
  });
  it('a row of B that points at A', () => {
    expect(
      report.failures.some(
        (f) => f.oracle === 'linked' && f.detail.includes('personal_data_erasure'),
      ),
    ).toBe(true);
  });
  it('a client-id replay that returns A’s entity', () => {
    expect(found('leaky.createApiClient', 'replayed')).toBe(true);
  });
  it('a service it cannot reach, which must get a case', () => {
    expect(found('leaky.strict', 'coverage')).toBe(true);
  });
  it('a service that ignores the entity’s scope', () => {
    expect(found('leaky.touchAnywhere', 'crossScope')).toBe(true);
  });
  it('and nothing on the services that behave', () => {
    const flagged = new Set(report.failures.map((f) => f.service));
    flagged.delete('*');
    expect([...flagged].sort()).toEqual([
      'leaky.createApiClient',
      'leaky.peekRole',
      'leaky.renameScope',
      'leaky.strict',
      'leaky.touchAnywhere',
    ]);
  });
});
