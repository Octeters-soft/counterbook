// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import fc from 'fast-check';
import {
  definePlugin,
  defineService,
  extensionField,
  readExtensionPii,
  storeExtensionPii,
} from '@counterbook/core';
import type { ExtensionPiiRefs } from '@counterbook/core';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { and, eq, sql } from 'drizzle-orm';
import { buildRegistry } from '../src/registry.js';
import { processedRequest, personalDataErasure, personalData } from '../src/schema.js';

const SUBJECT = 'people.person';

const peoplePlugin = () =>
  definePlugin({
    id: 'people',
    version: '1.0.0',
    extensibleEntities: [{ name: 'person', pii: true }],
    services: {
      create: defineService({
        input: z.object({ id: z.string(), name: z.string(), customFields: z.unknown().optional() }),
        output: z.object({
          id: z.string(),
          name: z.string(),
          customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
          refs: z.record(z.string(), z.record(z.string(), z.string())),
        }),
        permission: 'people.write',
        kind: 'mutation',
        async handler(input, ctx) {
          await ctx.pii.put({
            subjectType: SUBJECT,
            subjectId: input.id,
            field: 'people.name',
            value: input.name,
          });
          const parsed = ctx.extensionFields.parse('people.person', input.customFields ?? {});
          const refs = await storeExtensionPii(ctx, {
            subjectType: SUBJECT,
            subjectId: input.id,
            fieldPrefix: 'people.customFields',
            values: parsed.pii,
          });
          return {
            id: input.id,
            name: input.name,
            customFields: await readExtensionPii(ctx, parsed.customFields, refs),
            refs,
          };
        },
      }),
      read: defineService({
        input: z.object({ refs: z.record(z.string(), z.record(z.string(), z.string())) }),
        output: z.record(z.string(), z.record(z.string(), z.unknown())),
        permission: 'people.read',
        kind: 'query',
        handler: (input, ctx) => readExtensionPii(ctx, {}, input.refs as ExtensionPiiRefs),
      }),
      erase: defineService({
        input: z.object({ id: z.string(), reason: z.string().optional() }),
        output: z.number().int(),
        permission: 'people.write',
        kind: 'mutation',
        handler: (input, ctx) =>
          ctx.pii.eraseSubject(SUBJECT, input.id, input.reason ? { reason: input.reason } : {}),
      }),
      sneakyQuery: defineService({
        input: z.object({ id: z.string() }),
        output: z.string(),
        permission: 'people.read',
        kind: 'query',
        handler: (input, ctx) =>
          ctx.pii.put({ subjectType: SUBJECT, subjectId: input.id, field: 'x', value: 'y' }),
      }),
    },
    extensionFields: [
      extensionField({ entity: 'people.person', key: 'nickname', schema: z.string().optional() }),
    ],
  });

const packPlugin = () =>
  definePlugin({
    id: 'pack',
    version: '1.0.0',
    dependsOn: { people: '*' },
    extensionFields: [
      extensionField({
        entity: 'people.person',
        key: 'nationalId',
        schema: z.string().optional(),
        pii: true,
      }),
    ],
  });

const plugins = [peoplePlugin(), packPlugin(), testAuthorizer(() => true)];
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

async function pgCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    let e: unknown = err;
    while (e && typeof e === 'object') {
      if ('code' in e && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
      e = 'cause' in e ? e.cause : undefined;
    }
    return undefined;
  }
}

async function erasures(organizationId: string, subjectId: string) {
  return t.db
    .select()
    .from(personalDataErasure)
    .where(
      and(
        eq(personalDataErasure.organizationId, organizationId),
        eq(personalDataErasure.subjectId, subjectId),
      ),
    );
}

describe('erasure', () => {
  it('stores pii extension fields outside the entity and reads them back', async () => {
    const ctx = testCallContext();
    const out = await t.core.api.people.create(
      {
        id: 'p1',
        name: 'Ada',
        customFields: { people: { nickname: 'A' }, pack: { nationalId: 'N-1' } },
      },
      ctx,
    );
    expect(out.customFields).toEqual({ people: { nickname: 'A' }, pack: { nationalId: 'N-1' } });
    expect(out.refs.pack?.nationalId).toMatch(/^[0-9a-f-]{36}$/);
    const [row] = await t.db
      .select()
      .from(personalData)
      .where(eq(personalData.id, out.refs.pack?.nationalId ?? ''));
    expect(row).toMatchObject({
      subjectType: SUBJECT,
      subjectId: 'p1',
      fieldName: 'people.customFields.pack.nationalId',
    });
  });

  it('records an erasure once, with its reason and actor, and emits core.pii.erased', async () => {
    const ctx = testCallContext();
    const org = ctx.organizationId ?? '';
    const created = await t.core.api.people.create(
      { id: 'p2', name: 'Bea', customFields: { pack: { nationalId: 'N-2' } } },
      ctx,
    );
    expect(await t.core.api.people.erase({ id: 'p2', reason: 'subject request' }, ctx)).toBe(2);
    expect(await t.core.api.people.erase({ id: 'p2', reason: 'again' }, ctx)).toBe(0);
    const rows = await erasures(org, 'p2');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      subjectType: SUBJECT,
      reason: 'subject request',
      erasedFields: 2,
      actor: ctx.actor,
    });
    expect(await t.core.api.people.read({ refs: created.refs }, ctx)).toEqual({});
    const events = await t.db.execute(
      sql`SELECT payload FROM cb_core.event_log
          WHERE organization_id = ${org} AND type = 'core.pii.erased'`,
    );
    expect(events.rows).toEqual([
      { payload: { erasureId: rows[0]?.id, subjectType: SUBJECT, subjectId: 'p2', fields: 2 } },
    ]);
    expect(
      await pgCode(
        t.db.execute(sql`DELETE FROM cb_core.personal_data_erasure WHERE organization_id = ${org}`),
      ),
    ).toBe('55000');
  });

  it('drops a stored response that showed erased data; replaying its key fails', async () => {
    const ctx = { ...testCallContext(), idempotencyKey: 'create-p3' };
    const org = ctx.organizationId ?? '';
    const first = await t.core.api.people.create({ id: 'p3', name: 'Cy' }, ctx);
    expect(await t.core.api.people.create({ id: 'p3', name: 'Cy' }, ctx)).toEqual(first);
    const [record] = await t.db
      .select()
      .from(processedRequest)
      .where(and(eq(processedRequest.organizationId, org), eq(processedRequest.key, 'create-p3')));
    expect(record?.personalDataSubjects).toEqual([`${SUBJECT}:p3`]);
    await t.core.api.people.erase({ id: 'p3' }, testCallContext({ organizationId: org }));
    await expect(t.core.api.people.create({ id: 'p3', name: 'Cy' }, ctx)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_RESPONSE_ERASED',
    });
    const [after] = await t.db
      .select()
      .from(processedRequest)
      .where(and(eq(processedRequest.organizationId, org), eq(processedRequest.key, 'create-p3')));
    expect(after?.response).toBeNull();
    expect(after?.erasedAt).not.toBeNull();
  });

  it('runs queries in read-only transactions', async () => {
    // 25006: read_only_sql_transaction.
    expect(await pgCode(t.core.api.people.sneakyQuery({ id: 'p4' }, testCallContext()))).toBe(
      '25006',
    );
  });

  it('refuses at startup a pii extension field on an entity that does not store them', () => {
    const plain = definePlugin({ id: 'plain', version: '1.0.0', extensibleEntities: ['thing'] });
    const pack = definePlugin({
      id: 'leaky',
      version: '1.0.0',
      dependsOn: { plain: '*' },
      extensionFields: [
        extensionField({ entity: 'plain.thing', key: 'ssn', schema: z.string(), pii: true }),
      ],
    });
    expect(() => buildRegistry([plain, pack, testAuthorizer(() => true)])).toThrow(
      expect.objectContaining({
        params: {
          problems: [expect.stringMatching(/^EXTENSION_FIELD_PII_UNSUPPORTED/)],
        },
      }),
    );
  });

  it('leaves no live value of an erased subject (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 1, maxLength: 6 }),
        fc.constantFrom('a', 'b', 'c'),
        async (puts, victim) => {
          const ctx = testCallContext();
          const org = ctx.organizationId ?? '';
          for (const [i, who] of puts.entries()) {
            await t.core.api.people.create({ id: who, name: `n${String(i)}` }, ctx);
          }
          const expected = puts.filter((p) => p === victim).length;
          expect(await t.core.api.people.erase({ id: victim }, ctx)).toBe(expected);
          const live = await t.db
            .select({
              subjectId: personalData.subjectId,
              encryptedValue: personalData.encryptedValue,
            })
            .from(personalData)
            .where(eq(personalData.organizationId, org));
          for (const row of live) {
            if (row.subjectId === victim) expect(row.encryptedValue).toBeNull();
            else expect(row.encryptedValue).not.toBeNull();
          }
          expect(await erasures(org, victim)).toHaveLength(expected > 0 ? 1 : 0);
        },
      ),
      { numRuns: 15 },
    );
  });
});
