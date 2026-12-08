// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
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
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId: 'http' }, organizationId } : null,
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
  return async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

describe('item', () => {
  it('accepts the industry plugin item type and replays the create', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const each = await post('/item/units', { code: 'ea', name: 'Each' });
    const box = await post('/item/units', { code: 'box', name: 'Box' });
    const body = { type: 'eventKit', name: 'Welcome box', stockUnitId: each.body.id };
    const headers = { 'idempotency-key': 'event-kit-1' };
    const first = await post('/item/items', body, headers);
    const second = await post('/item/items', body, headers);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ type: 'eventKit', tracked: false, code: 'IT-00001' });
    expect(second.body).toEqual(first.body);
    await post('/item/items/conversions', {
      itemId: first.body.id,
      fromUnitId: box.body.id,
      toUnitId: each.body.id,
      factor: '12',
    });
    const converted = await post('/item/convert', {
      itemId: first.body.id,
      quantity: '2',
      fromUnitId: box.body.id,
      toUnitId: each.body.id,
    });
    expect(converted.body.quantity).toBe('24');
  });
});
