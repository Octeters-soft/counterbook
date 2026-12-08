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

function client(organizationId: string) {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

describe('the country pack and the industry plugin extend party', () => {
  it('requires a valid Examplestan TIN for local suppliers, over HTTP', async () => {
    const post = client(testCallContext().organizationId ?? '');
    const supplier = {
      kind: 'organization',
      displayName: 'Local Supplies',
      roles: [{ role: 'supplier', terms: { paymentTermsDays: 45 } }],
      addresses: [{ purpose: 'registered', lines: ['7 Dock Rd'], country: 'XS' }],
    };
    const missing = await post('/party/parties', supplier);
    expect(missing.status).toBe(422);
    expect(missing.body).toMatchObject({
      code: 'PARTY_IDENTIFIER_INVALID',
      params: { reason: 'examplestan.supplier_tin_required' },
    });

    const badChecksum = await post('/party/parties', {
      ...supplier,
      taxIdentifiers: [{ type: 'examplestan-tin', value: '123-456-789' }],
    });
    expect(badChecksum.body).toMatchObject({
      code: 'PARTY_IDENTIFIER_INVALID',
      params: { reason: 'examplestan.tax_number_checksum' },
    });

    const created = await post('/party/parties', {
      ...supplier,
      taxIdentifiers: [{ type: 'examplestan-tin', value: '123-456-784' }],
      payoutMethods: [
        {
          type: 'examplestan-mobile-wallet',
          details: { provider: 'expay', msisdn: '+9991234567' },
          isDefault: true,
        },
      ],
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      code: 'P-00001',
      taxIdentifiers: [{ type: 'examplestan-tin', country: 'XS', value: '123456784' }],
      payoutMethods: [{ label: 'expay ••••4567', isDefault: true }],
    });

    const found = await post('/party/tax-identifiers/find', {
      type: 'examplestan-tin',
      value: '123 456 784',
    });
    expect(found.body).toEqual([expect.objectContaining({ id: created.body.id })]);
  });

  it('registers the industry plugin’s venue role', async () => {
    const ctx = testCallContext();
    const venue = await t.core.api.party.create(
      {
        kind: 'organization',
        displayName: 'Harbour Hall',
        roles: [{ role: 'venue', terms: { capacity: 400 } }],
      },
      ctx,
    );
    expect(venue.roles).toEqual([
      { role: 'venue', terms: { capacity: 400, indoor: true }, active: true },
    ]);
    await expect(
      t.core.api.party.addRole({ partyId: venue.id, role: 'venue', terms: { capacity: 0 } }, ctx),
    ).rejects.toMatchObject({ code: 'PARTY_ROLE_TERMS_INVALID' });
  });
});
