// SPDX-License-Identifier: MIT
import { createCipheriv, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { definePlugin, defineService, plaintextCipher } from '@counterbook/core';
import type { CallContext, PiiCipher } from '@counterbook/core';
import { personalData } from '@counterbook/core/schema';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { aesGcmCipher, platform, PiiCipherRequired } from '../src/index.js';
import { headerIdentity } from '../src/dev.js';

// AES-256-GCM for the PII store, keyed search, rotation.

const key = () => randomBytes(32).toString('base64');
const K1 = key();
const K2 = key();
const S1 = key();
const S2 = key();
const ctxA = { organizationId: 'org-a', ref: 'ref-1' };

/** A value sealed the way 0.1 and 0.2 did: format `v1.`, bound to `opencore-pii:v1`. */
function legacySeal(keyBase64: string, plaintext: string, context: typeof ctxA): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), iv, {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(`opencore-pii:v1:${context.organizationId}:${context.ref}`, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url')}`;
}

describe('aesGcmCipher', () => {
  const cipher = aesGcmCipher({
    keys: { k1: K1 },
    current: 'k1',
    search: { keys: { s1: S1 }, current: 's1' },
  });

  it('round-trips a value and never repeats a encryptedValue', async () => {
    const a = await cipher.encrypt('"AB-123"', ctxA);
    const b = await cipher.encrypt('"AB-123"', ctxA);
    expect(a).not.toBe(b);
    expect(a.startsWith('v2.')).toBe(true);
    expect(a).not.toContain('AB-123');
    expect(await cipher.decrypt(a, 'k1', ctxA)).toBe('"AB-123"');
  });

  it('refuses a encryptedValue moved to another row or organization, changed, or under an unknown key', async () => {
    const sealed = await cipher.encrypt('"secret"', ctxA);
    const code = { code: 'PII_DECRYPT_FAILED' };
    await expect(cipher.decrypt(sealed, 'k1', { ...ctxA, ref: 'ref-2' })).rejects.toMatchObject(
      code,
    );
    await expect(
      cipher.decrypt(sealed, 'k1', { ...ctxA, organizationId: 'org-b' }),
    ).rejects.toMatchObject(code);
    const bytes = Buffer.from(sealed.slice(3), 'base64url');
    for (const at of [0, 20, bytes.length - 1]) {
      const changed = Buffer.from(bytes);
      changed[at] = (changed[at] ?? 0) ^ 1;
      await expect(
        cipher.decrypt(`v2.${changed.toString('base64url')}`, 'k1', ctxA),
      ).rejects.toMatchObject(code);
    }
    await expect(cipher.decrypt(sealed, 'k9', ctxA)).rejects.toMatchObject(code);
    await expect(cipher.decrypt('garbage', 'k1', ctxA)).rejects.toMatchObject(code);
    await expect(cipher.encrypt('"x"')).rejects.toThrow(/row context/);
  });

  it('reads values sealed by 0.2, only on their own row, and lists that format as stale', async () => {
    const old = legacySeal(K1, '"AB-123"', ctxA);
    expect(await cipher.decrypt(old, 'k1', ctxA)).toBe('"AB-123"');
    await expect(cipher.decrypt(old, 'k1', { ...ctxA, ref: 'ref-2' })).rejects.toMatchObject({
      code: 'PII_DECRYPT_FAILED',
    });
    // The same bytes under the new format's binding do not open.
    await expect(cipher.decrypt(`v2.${old.slice(3)}`, 'k1', ctxA)).rejects.toMatchObject({
      code: 'PII_DECRYPT_FAILED',
    });
    expect(cipher.staleFormats).toEqual(['v1.']);
  });

  it('reads rows written before encryption as they are', async () => {
    expect(await cipher.decrypt('"plain"', 'plaintext', ctxA)).toBe('"plain"');
  });

  it('hashes with a keyed HMAC that names its search key', async () => {
    const hash = await cipher.lookupHash('ab-123');
    expect(hash).toMatch(/^s1:[0-9a-f]{64}$/);
    expect(hash.slice(3)).not.toBe(await plaintextCipher.lookupHash('ab-123'));
    const other = aesGcmCipher({
      keys: { k1: K1 },
      current: 'k1',
      search: { keys: { s1: S2 }, current: 's1' },
    });
    expect(await other.lookupHash('ab-123')).not.toBe(hash);
    const all = await cipher.lookupHashes?.('ab-123');
    expect(all).toContain(hash);
    expect(all).toContain(await plaintextCipher.lookupHash('ab-123'));
  });

  it('checks its keys at startup', () => {
    const search = { keys: { s1: S1 }, current: 's1' };
    expect(() => aesGcmCipher({ keys: { k1: 'c2hvcnQ=' }, current: 'k1', search })).toThrow(
      /32 bytes/,
    );
    expect(() => aesGcmCipher({ keys: { k1: K1 }, current: 'k2', search })).toThrow(
      /not in its key ring/,
    );
    expect(() => aesGcmCipher({ keys: { K1: K1 }, current: 'K1', search })).toThrow(/key id/);
    expect(() => aesGcmCipher({ keys: { plaintext: K1 }, current: 'plaintext', search })).toThrow(
      /key id/,
    );
    expect(() =>
      aesGcmCipher({
        keys: { k1: K1 },
        current: 'k1',
        search: { keys: { s1: K1 }, current: 's1' },
      }),
    ).toThrow(/repeats another key/);
    expect(() =>
      aesGcmCipher({ keys: { k1: randomBytes(32) }, current: 'k1', search }),
    ).not.toThrow();
  });
});

describe('platform({ pii })', () => {
  const before = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = before;
  });

  it('refuses a production start without a cipher unless plain text is allowed', () => {
    const identity = headerIdentity();
    process.env.NODE_ENV = 'production';
    expect(() => platform({ identity })).toThrow(PiiCipherRequired);
    expect(() => platform({ identity, pii: { allowPlaintext: true } })).not.toThrow();
    const cipher = aesGcmCipher({
      keys: { k1: K1 },
      current: 'k1',
      search: { keys: { s1: S1 }, current: 's1' },
    });
    expect(() => platform({ identity, pii: { cipher } })).not.toThrow();
    process.env.NODE_ENV = 'test';
    expect(() => platform({ identity })).not.toThrow();
  });
});

describe('the PII store with encryption (Postgres)', () => {
  // The host turns encryption on and rotates keys between calls; the cipher it installed
  // delegates to whichever cipher is active.
  let active: PiiCipher = plaintextCipher;
  const switchable = {
    get keyId() {
      return active.keyId;
    },
    get searchKeyId() {
      return active.searchKeyId;
    },
    get staleFormats() {
      return active.staleFormats;
    },
    encrypt: (plain, context) => active.encrypt(plain, context),
    decrypt: (sealed, keyId, context) => active.decrypt(sealed, keyId, context),
    lookupHash: (normalized) => active.lookupHash(normalized),
    lookupHashes: (normalized) =>
      active.lookupHashes
        ? active.lookupHashes(normalized)
        : active.lookupHash(normalized).then((h) => [h]),
  } as PiiCipher;

  const vault = definePlugin({
    id: 'vault',
    version: '0.0.0',
    dependsOn: { platform: '*' },
    services: {
      put: defineService({
        input: z.object({ subjectId: z.string(), value: z.string(), searchable: z.boolean() }),
        output: z.string(),
        permission: 'vault.use',
        kind: 'mutation',
        handler: (input, ctx) =>
          ctx.pii.put({
            subjectType: 'vault.person',
            subjectId: input.subjectId,
            field: 'vault.nationalId',
            value: input.value,
            searchable: input.searchable,
          }),
      }),
      get: defineService({
        input: z.object({ refs: z.array(z.string()) }),
        output: z.record(z.string(), z.unknown()),
        permission: 'vault.use',
        kind: 'query',
        async handler(input, ctx) {
          const values = await ctx.pii.get(input.refs);
          return Object.fromEntries(
            [...values].map(([ref, v]) => [ref, v.erased ? { erased: true } : v.value]),
          );
        },
      }),
      find: defineService({
        input: z.object({ value: z.string() }),
        output: z.array(z.string()),
        permission: 'vault.use',
        kind: 'query',
        handler: async (input, ctx) => [
          ...(await ctx.pii.findBySearch('vault.nationalId', input.value)),
        ],
      }),
      erase: defineService({
        input: z.object({ subjectId: z.string() }),
        output: z.number(),
        permission: 'vault.use',
        kind: 'mutation',
        handler: (input, ctx) => ctx.pii.eraseSubject('vault.person', input.subjectId),
      }),
    },
    permissions: [{ id: 'vault.use' }],
  });
  const plugins = [
    platform({ identity: headerIdentity(), pii: { cipher: switchable } }),
    vault,
  ] as const;
  let t: TestCore<typeof plugins>;

  beforeAll(async () => {
    t = await createTestCore({ plugins });
  });
  afterAll(async () => {
    await t.close();
  });

  async function newOrg(): Promise<CallContext> {
    const organizationId = testOrganizationId();
    await t.core.api.platform.createOrganization(
      { ownerUserId: 'owner' },
      { actor: systemActor('bootstrap'), organizationId },
    );
    return { actor: { type: 'user', userId: 'owner' }, organizationId };
  }
  const row = async (ref: string) => {
    const [r] = await t.db.select().from(personalData).where(eq(personalData.id, ref));
    if (!r) throw new Error(`no row ${ref}`);
    return r;
  };

  it('turns encryption on without downtime, rekeys in batches and rotates keys', async () => {
    active = plaintextCipher;
    const ctx = await newOrg();
    const other = await newOrg();
    const api = t.core.api;
    const a = await api.vault.put({ subjectId: 'p1', value: 'AB-111', searchable: true }, ctx);
    const b = await api.vault.put({ subjectId: 'p2', value: 'AB-222', searchable: false }, ctx);
    await api.vault.put({ subjectId: 'p9', value: 'ZZ-999', searchable: true }, other);
    expect((await row(a)).encryptedValue).toContain('AB-111');

    // Encryption on: old rows still read and search, new rows are sealed.
    active = aesGcmCipher({
      keys: { k1: K1 },
      current: 'k1',
      search: { keys: { s1: S1 }, current: 's1' },
    });
    expect(await api.vault.get({ refs: [a, b] }, ctx)).toEqual({ [a]: 'AB-111', [b]: 'AB-222' });
    expect(await api.vault.find({ value: ' ab-111 ' }, ctx)).toEqual([a]);
    const c = await api.vault.put({ subjectId: 'p3', value: 'AB-333', searchable: true }, ctx);
    const sealed = await row(c);
    expect(sealed.encryptionKeyId).toBe('k1');
    expect(sealed.encryptedValue).not.toContain('AB-333');
    expect(sealed.lookupHash).toMatch(/^s1:/);
    expect(await api.platform.piiKeyStatus({}, ctx)).toEqual({
      staleFormat: 0,
      keys: [
        { keyId: 'k1', values: 1 },
        { keyId: 'plaintext', values: 2 },
      ],
      searchKeys: [
        { searchKeyId: 's1', values: 1 },
        { searchKeyId: 'unkeyed', values: 1 },
      ],
    });

    expect(await api.platform.rekeyPii({ limit: 1 }, ctx)).toEqual({ rekeyed: 1, remaining: 1 });
    expect(await api.platform.rekeyPii({}, ctx)).toEqual({ rekeyed: 1, remaining: 0 });
    expect(await api.platform.rekeyPii({}, ctx)).toEqual({ rekeyed: 0, remaining: 0 });
    expect((await row(a)).encryptedValue).not.toContain('AB-111');
    expect(await api.platform.piiKeyStatus({}, ctx)).toEqual({
      staleFormat: 0,
      keys: [{ keyId: 'k1', values: 3 }],
      searchKeys: [{ searchKeyId: 's1', values: 2 }],
    });
    // The other organization is untouched by this organization's rekey.
    expect((await api.platform.piiKeyStatus({}, other)).keys).toEqual([
      { keyId: 'plaintext', values: 1 },
    ]);

    // Rotation: the new keys write, the old ones still read and search until the rekey ends.
    active = aesGcmCipher({
      keys: { k1: K1, k2: K2 },
      current: 'k2',
      search: { keys: { s1: S1, s2: S2 }, current: 's2' },
    });
    expect(await api.vault.find({ value: 'AB-333' }, ctx)).toEqual([c]);
    expect(await api.platform.rekeyPii({}, ctx)).toEqual({ rekeyed: 3, remaining: 0 });
    expect(await api.vault.get({ refs: [a, b, c] }, ctx)).toEqual({
      [a]: 'AB-111',
      [b]: 'AB-222',
      [c]: 'AB-333',
    });
    expect(await api.vault.find({ value: 'ab-111' }, ctx)).toEqual([a]);
    expect(await api.platform.piiKeyStatus({}, ctx)).toEqual({
      staleFormat: 0,
      keys: [{ keyId: 'k2', values: 3 }],
      searchKeys: [{ searchKeyId: 's2', values: 2 }],
    });

    // A encryptedValue copied onto another row does not decrypt there.
    const own = (await row(a)).encryptedValue;
    await t.db
      .update(personalData)
      .set({ encryptedValue: (await row(c)).encryptedValue })
      .where(eq(personalData.id, a));
    await expect(api.vault.get({ refs: [a] }, ctx)).rejects.toMatchObject({
      code: 'PII_DECRYPT_FAILED',
    });
    await t.db.update(personalData).set({ encryptedValue: own }).where(eq(personalData.id, a));

    // Erasure works the same under encryption, and a rekey leaves erased rows alone.
    expect(await api.vault.erase({ subjectId: 'p3' }, ctx)).toBe(1);
    expect(await row(c)).toMatchObject({ encryptedValue: null, lookupHash: null });
    active = aesGcmCipher({
      keys: { k2: K2, k3: K1 },
      current: 'k3',
      search: { keys: { s2: S2 }, current: 's2' },
    });
    expect(await api.platform.rekeyPii({}, ctx)).toEqual({ rekeyed: 2, remaining: 0 });
    expect((await row(c)).encryptionKeyId).toBe('k2');
    expect(await api.vault.get({ refs: [a, c] }, ctx)).toEqual({
      [a]: 'AB-111',
      [c]: { erased: true },
    });
  });

  it('rewrites values sealed by 0.2 into the current format', async () => {
    active = aesGcmCipher({
      keys: { k1: K1 },
      current: 'k1',
      search: { keys: { s1: S1 }, current: 's1' },
    });
    const ctx = await newOrg();
    const api = t.core.api;
    const a = await api.vault.put({ subjectId: 'p1', value: 'AB-111', searchable: false }, ctx);
    const b = await api.vault.put({ subjectId: 'p2', value: 'AB-222', searchable: false }, ctx);
    // Row a as 0.2 left it: same key, old format and binding.
    const organizationId = ctx.organizationId as string;
    await t.db
      .update(personalData)
      .set({ encryptedValue: legacySeal(K1, '"AB-111"', { organizationId, ref: a }) })
      .where(eq(personalData.id, a));
    expect((await row(a)).encryptedValue?.startsWith('v1.')).toBe(true);
    expect(await api.vault.get({ refs: [a, b] }, ctx)).toEqual({ [a]: 'AB-111', [b]: 'AB-222' });
    expect((await api.platform.piiKeyStatus({}, ctx)).staleFormat).toBe(1);

    expect(await api.platform.rekeyPii({}, ctx)).toEqual({ rekeyed: 1, remaining: 0 });
    expect((await row(a)).encryptedValue?.startsWith('v2.')).toBe(true);
    expect((await api.platform.piiKeyStatus({}, ctx)).staleFormat).toBe(0);
    expect(await api.vault.get({ refs: [a] }, ctx)).toEqual({ [a]: 'AB-111' });
  });
});
