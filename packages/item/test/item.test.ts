// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contribute,
  createCore,
  definePlugin,
  drizzleAdapter,
  extensionField,
} from '@counterbook/core';
import { z } from 'zod';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { item, itemTypesPoint, referenceChecksPoint } from '../src/index.js';

const referenced = new Set<string>();

const plugins = [
  item(),
  definePlugin({
    id: 'item-test',
    version: '0.0.0',
    dependsOn: { item: '*' },
    extensionFields: [
      extensionField({ entity: 'item.item', key: 'shelf', schema: z.string().optional() }),
    ],
    contributes: [
      contribute(itemTypesPoint, { id: 'kit', label: 'Kit', tracked: false }),
      contribute(referenceChecksPoint, {
        id: 'test-refs',
        isReferenced: (_ctx, itemId) => Promise.resolve(referenced.has(itemId)),
      }),
    ],
  }),
  testAuthorizer(() => true),
];

let t: TestCore<typeof plugins>;
beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

describe('item', () => {
  it('converts through global and per-item units, and refuses a second path', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    const kg = await api.createUnit({ code: 'kg', name: 'Kilogram' }, ctx);
    const g = await api.createUnit({ code: 'g', name: 'Gram' }, ctx);
    const bag = await api.createUnit({ code: 'bag', name: 'Bag' }, ctx);
    await api.setUnitConversion({ fromUnitId: kg.id, toUnitId: g.id, factor: '1000' }, ctx);
    const goods = await api.createCategory(
      { code: 'GOODS', name: 'Goods', valuationMethod: 'fifo' },
      ctx,
    );
    const rice = await api.createItem(
      {
        type: 'stock',
        name: 'Rice',
        categoryId: goods.id,
        stockUnitId: kg.id,
        purchaseUnitId: bag.id,
      },
      ctx,
    );
    expect(rice.code).toMatch(/^IT-\d{5}$/);
    expect(rice.resolvedValuation).toBe('fifo');
    expect(rice.issueUnitId).toBe(kg.id);
    await api.setItemUnitConversion(
      { itemId: rice.id, fromUnitId: bag.id, toUnitId: kg.id, factor: '50' },
      ctx,
    );
    const grams = await api.convert(
      { itemId: rice.id, quantity: '2', fromUnitId: bag.id, toUnitId: g.id },
      ctx,
    );
    expect(grams.quantity).toBe('100000');
    await expect(
      api.setItemUnitConversion(
        { itemId: rice.id, fromUnitId: bag.id, toUnitId: g.id, factor: '50000' },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'ITEM_INVALID', params: { reason: 'cycle' } });
    const overridden = await api.updateItem(
      { itemId: rice.id, version: rice.version, valuationMethod: 'movingAverage' },
      ctx,
    );
    expect((await api.valuation({ itemId: overridden.id }, ctx)).method).toBe('movingAverage');
  });

  it('keeps price history by supplier and date', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    const each = await api.createUnit({ code: 'ea', name: 'Each' }, ctx);
    const created = await api.createItem(
      { type: 'kit', name: 'Welcome kit', stockUnitId: each.id },
      ctx,
    );
    expect(created.tracked).toBe(false);
    await api.recordPrice(
      {
        itemId: created.id,
        unitId: each.id,
        currency: 'USD',
        amount: '10',
        effectiveDate: '2026-01-01',
      },
      ctx,
    );
    const feb = {
      id: '018f3b2e-7c31-7c31-8c31-7c318c3100aa',
      itemId: created.id,
      unitId: each.id,
      currency: 'USD',
      amount: '12',
      effectiveDate: '2026-02-01',
    };
    const recorded = await api.recordPrice(feb, ctx);
    // A retry with the same id replays; the same id with other content is a conflict.
    expect(await api.recordPrice(feb, ctx)).toEqual(recorded);
    await expect(api.recordPrice({ ...feb, amount: '13' }, ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const supplier = '018f3b2e-7c31-7c31-8c31-7c318c317c31';
    await api.recordPrice(
      {
        itemId: created.id,
        supplierPartyId: supplier,
        unitId: each.id,
        currency: 'USD',
        amount: '9',
        effectiveDate: '2026-01-01',
      },
      ctx,
    );
    expect(
      (await api.priceAt({ itemId: created.id, unitId: each.id, asOf: '2026-01-15' }, ctx))?.amount,
    ).toBe('10');
    expect(
      (await api.priceAt({ itemId: created.id, unitId: each.id, asOf: '2026-02-01' }, ctx))?.amount,
    ).toBe('12');
    expect(
      (
        await api.priceAt(
          { itemId: created.id, unitId: each.id, asOf: '2026-03-01', supplierPartyId: supplier },
          ctx,
        )
      )?.amount,
    ).toBe('9');
  });

  it('rejects an unknown type, a tracked item with no stock unit, and a referenced delete', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    await expect(api.createItem({ type: 'nope', name: 'Missing' }, ctx)).rejects.toMatchObject({
      code: 'ITEM_INVALID',
      params: { reason: 'type' },
    });
    await expect(api.createItem({ type: 'stock', name: 'Loose' }, ctx)).rejects.toMatchObject({
      code: 'ITEM_INVALID',
      params: { reason: 'tracked' },
    });
    const each = await api.createUnit({ code: 'pc', name: 'Piece' }, ctx);
    const created = await api.createItem(
      { type: 'service', name: 'Labour', stockUnitId: each.id },
      ctx,
    );
    referenced.add(created.id);
    await expect(api.deleteItem({ itemId: created.id }, ctx)).rejects.toMatchObject({
      code: 'ITEM_REFERENCED',
    });
    referenced.delete(created.id);
    expect(await api.deleteItem({ itemId: created.id }, ctx)).toEqual({ itemId: created.id });
  });

  it('treats both directions of a pair as one fact and converts back exactly', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    const yard = await api.createUnit({ code: 'yd', name: 'Yard' }, ctx);
    const foot = await api.createUnit({ code: 'ft', name: 'Foot' }, ctx);
    const set = await api.setUnitConversion(
      { fromUnitId: yard.id, toUnitId: foot.id, factor: '3' },
      ctx,
    );
    await expect(
      api.setUnitConversion({ fromUnitId: foot.id, toUnitId: yard.id, factor: '3' }, ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT', params: { reason: 'conversion' } });
    const back = await api.convert({ quantity: '3', fromUnitId: foot.id, toUnitId: yard.id }, ctx);
    expect(back.quantity).toBe('1');
    const again = await api.setUnitConversion(
      { fromUnitId: yard.id, toUnitId: foot.id, factor: '3' },
      ctx,
    );
    expect(again.id).toBe(set.id);
  });

  it('refuses a global conversion that opens a second path for an item', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    const crate = await api.createUnit({ code: 'crate', name: 'Crate' }, ctx);
    const pack = await api.createUnit({ code: 'pack', name: 'Pack' }, ctx);
    const bottle = await api.createUnit({ code: 'bottle', name: 'Bottle' }, ctx);
    const water = await api.createItem(
      { type: 'stock', name: 'Water', stockUnitId: bottle.id },
      ctx,
    );
    await api.setItemUnitConversion(
      { itemId: water.id, fromUnitId: crate.id, toUnitId: bottle.id, factor: '24' },
      ctx,
    );
    await api.setUnitConversion({ fromUnitId: crate.id, toUnitId: pack.id, factor: '4' }, ctx);
    await expect(
      api.setUnitConversion({ fromUnitId: pack.id, toUnitId: bottle.id, factor: '5' }, ctx),
    ).rejects.toMatchObject({ code: 'ITEM_INVALID', params: { reason: 'cycle' } });
  });

  it('lets only one of two concurrent updates with the same version win', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    const box = await api.createUnit({ code: 'box', name: 'Box' }, ctx);
    const created = await api.createItem({ type: 'stock', name: 'Tape', stockUnitId: box.id }, ctx);
    const results = await Promise.allSettled([
      api.updateItem({ itemId: created.id, version: created.version, name: 'Tape A' }, ctx),
      api.updateItem({ itemId: created.id, version: created.version, name: 'Tape B' }, ctx),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ code: 'CONFLICT', params: { reason: 'version' } });
  });

  it('skips hand-entered codes when numbering, replays by id, and refuses pii fields', async () => {
    const ctx = testCallContext();
    const api = t.core.api.item;
    await api.createItem({ type: 'kit', name: 'Manual', code: 'IT-00001' }, ctx);
    const auto = await api.createItem({ type: 'kit', name: 'Auto' }, ctx);
    expect(auto.code).toBe('IT-00002');
    const again = await api.createItem({ id: auto.id, type: 'kit', name: 'Auto' }, ctx);
    expect(again).toEqual(auto);
    await expect(
      api.createItem({ id: auto.id, type: 'kit', name: 'Auto', code: 'OTHER' }, ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT', params: { reason: 'item id' } });
    const leaky = definePlugin({
      id: 'leaky',
      version: '0.0.0',
      dependsOn: { item: '*' },
      extensionFields: [
        extensionField({
          entity: 'item.item',
          key: 'supplierContact',
          schema: z.string(),
          pii: true,
        }),
      ],
    });
    // Items store no personal data, so core refuses the field before anything runs.
    expect(() =>
      createCore({
        plugins: [item(), leaky, testAuthorizer(() => true)],
        database: drizzleAdapter(t.db),
      }),
    ).toThrow(
      expect.objectContaining({
        params: { problems: [expect.stringMatching(/^EXTENSION_FIELD_PII_UNSUPPORTED/)] },
      }),
    );
  });
});
