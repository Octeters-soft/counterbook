// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { sql } from 'drizzle-orm';
import { hostPlugins } from '../src/plugins.js';

const plugins = hostPlugins();
let t: TestCore<typeof plugins>;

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

type Body = Record<string, unknown> & { id?: string };

function client(organizationId: string) {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, 'x-user': 'clerk' },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

describe('budget monitor', () => {
  it('fires when a materials journal crosses 80% of the budget', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const setup = await post('/accounting/setup', {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    });
    expect(setup.status).toBe(200);
    expect(
      (
        await post('/accounting/fiscal-years', {
          code: 'FY26',
          startDate: '2026-01-01',
          layout: 'monthly',
        })
      ).status,
    ).toBe(200);
    const chart = await post('/accounting/accounts/template', {
      templateId: 'examplestan-standard',
    });
    expect(chart.status).toBe(200);
    const ids: Record<string, string> = {};
    for (const account of chart.body.accounts as { code: string; id: string }[]) {
      ids[account.code] = account.id;
    }
    const created = await post('/budget/budgets', {
      code: 'OPS',
      name: 'Operations',
      from: '2026-01-01',
      to: '2026-12-31',
      policy: { requisition: 'stop', order: 'stop', actual: 'stop' },
      thresholds: [80, 100],
      lines: [{ accountId: ids['5400'], amount: '100000' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect((await post('/budget/budgets/submit', { id: created.body.id })).status).toBe(200);
    const posted = await post('/accounting/postings', {
      reference: 'materials-80',
      postingDate: '2026-06-15',
      source: { type: 'manual', id: 'materials-80' },
      lines: [
        { account: { code: '5400' }, amount: '80000' },
        { account: { code: '1010' }, amount: '-80000' },
      ],
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    const rows = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM cb_core.event_log
          WHERE organization_id = ${organizationId} AND type = 'budget.threshold.crossed'`,
    );
    expect((rows.rows[0] as { n: number }).n).toBe(1);
  });
});
