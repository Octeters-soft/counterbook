// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallContext } from '@counterbook/core';
import { organizationColumnCheck, tenantIsolationSweep } from '@counterbook/test-utils/isolation';
import type { IsolationReport, Organization } from '@counterbook/test-utils/isolation';
import { platformIsolationCases } from '../src/testing.js';
import { simpleWorld } from './pathways.js';
import type { World } from './pathways.js';

// The tenant isolation sweep over platform's own services (and the suite plugin).
let w: World;
let report: IsolationReport;

async function organization(label: 'A' | 'B'): Promise<Organization> {
  const { organizationId, ownerId } = await w.organization(`owner${label}`);
  return { organizationId, actor: { type: 'user', userId: ownerId } };
}

/** Organization A with something in every platform table. */
async function seed(a: Organization): Promise<void> {
  const ctx: CallContext = { actor: a.actor, organizationId: a.organizationId };
  const p = w.t.core.api.platform;
  const writer = await p.createRole(
    { key: 'writer', name: 'Writer', permissions: ['suite.*'] },
    ctx,
  );
  const region = await p.createScope({ type: 'branch', code: 'N', name: 'North' }, ctx);
  await p.createScope({ type: 'branch', code: 'S', name: 'South' }, ctx);
  const bob = await w.addMember(a.organizationId, 'ownerA', 'bob');
  await p.grant({ userId: bob, roleId: writer.id, scopeId: region.id }, ctx);
  const made = await p.createApiClient({ name: 'A integration' }, ctx);
  await p.grant({ clientId: made.client.id, roleId: writer.id }, ctx);
}

beforeAll(async () => {
  w = await simpleWorld();
  report = await tenantIsolationSweep({
    core: w.t.core,
    pool: w.t.pool,
    organization,
    seed,
    include: (s) => s.pluginId === 'platform' || s.pluginId === 'suite',
    cases: platformIsolationCases,
  });
});
afterAll(async () => {
  await w.close();
});

describe('tenant isolation: platform', () => {
  it('finds no isolation failure as B’s owner or B’s API client', () => {
    expect(report.failures).toEqual([]);
    expect(report.crashes).toEqual([]);
  });

  it('reaches every platform service', () => {
    const swept = new Set(report.results.map((r) => r.service));
    expect(swept.size).toBeGreaterThan(20);
    expect(report.reached).toEqual([...swept].sort());
    expect(Object.keys(report.exempt).sort()).toEqual([
      'platform.createOrganization',
      'platform.openApprovalRequest',
      'platform.pruneGrants',
      'platform.verifyApiKey',
    ]);
  });

  it('keeps every platform table per organization', async () => {
    const missing = await organizationColumnCheck(w.t.pool, {});
    expect(missing.filter((t) => t.startsWith('cb_platform.'))).toEqual([]);
  });
});
