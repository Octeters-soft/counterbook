// SPDX-License-Identifier: MIT
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { defineError } from '@counterbook/core';
import type { PiiCipher, PiiCipherContext } from '@counterbook/core';

/** A stored value could not be decrypted: unknown key, or the data or its row binding changed. */
export const PiiDecryptFailed = defineError<{ ref: string; keyId: string }>('PII_DECRYPT_FAILED', {
  status: 500,
  message: 'Stored personal data could not be decrypted with key {keyId}.',
});

/** A key as the host supplies it: 32 bytes, or their base64 / base64url text. */
export type PiiKeyMaterial = string | Uint8Array;

export interface AesGcmCipherOptions {
  /** Encryption keys by id. Keep retired keys here until `piiKeyStatus` shows no rows use them. */
  readonly keys: Readonly<Record<string, PiiKeyMaterial>>;
  /** The key id new values are encrypted with. */
  readonly current: string;
  /** HMAC keys for exact-match search, rotated on their own. */
  readonly search: {
    readonly keys: Readonly<Record<string, PiiKeyMaterial>>;
    readonly current: string;
  };
}

const KEY_ID = /^[a-z0-9-]{1,32}$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The format new values are sealed in. */
const FORMAT = 'v2.';
/**
 * The format 0.1 and 0.2 wrote, bound to the old project name. Still read, and rewritten by
 * `platform.rekeyPii`; removed in 1.0.
 */
const LEGACY_FORMAT = 'v1.';
const PLAINTEXT = 'plaintext';

function keyBytes(kind: string, id: string, material: PiiKeyMaterial): Buffer {
  if (!KEY_ID.test(id) || id === PLAINTEXT) {
    throw new Error(
      `aesGcmCipher: ${kind} key id "${id}" must match ${String(KEY_ID)} and not be "plaintext"`,
    );
  }
  const bytes =
    typeof material === 'string'
      ? Buffer.from(material.trim(), /[-_]/.test(material) ? 'base64url' : 'base64')
      : Buffer.from(material);
  if (bytes.length !== KEY_BYTES) {
    throw new Error(
      `aesGcmCipher: ${kind} key "${id}" must be ${String(KEY_BYTES)} bytes, got ${String(bytes.length)}`,
    );
  }
  return bytes;
}

function keyRing(
  kind: string,
  keys: Readonly<Record<string, PiiKeyMaterial>>,
  current: string,
  seen: Buffer[],
): Map<string, Buffer> {
  const ring = new Map<string, Buffer>();
  for (const [id, material] of Object.entries(keys)) {
    const bytes = keyBytes(kind, id, material);
    if (seen.some((other) => other.equals(bytes))) {
      throw new Error(`aesGcmCipher: ${kind} key "${id}" repeats another key; use distinct keys`);
    }
    seen.push(bytes);
    ring.set(id, bytes);
  }
  if (!ring.has(current)) {
    throw new Error(`aesGcmCipher: the current ${kind} key "${current}" is not in its key ring`);
  }
  return ring;
}

function aad(context: PiiCipherContext | undefined, format: string): Buffer {
  if (!context) {
    throw new Error('aesGcmCipher: a value must be encrypted with its row context');
  }
  const binding = format === LEGACY_FORMAT ? 'opencore-pii:v1' : 'counterbook-pii:v2';
  return Buffer.from(`${binding}:${context.organizationId}:${context.ref}`, 'utf8');
}

/**
 * AES-256-GCM encryption for the PII store, on `node:crypto`. Each value gets a
 * fresh 12-byte IV and is bound to its organization and row. Search hashes are HMAC-SHA256 with
 * a separate key ring, stored as `<searchKeyId>:<hex>`. Rows written before encryption was turned
 * on (`key_id = 'plaintext'`) are still read; `platform.rekeyPii` encrypts them.
 */
export function aesGcmCipher(options: AesGcmCipherOptions): PiiCipher {
  const seen: Buffer[] = [];
  const keys = keyRing('encryption', options.keys, options.current, seen);
  const searchKeys = keyRing('search', options.search.keys, options.search.current, seen);
  const currentKey = keys.get(options.current);
  const currentSearch = searchKeys.get(options.search.current);
  if (!currentKey || !currentSearch) throw new Error('unreachable: checked by keyRing');

  const hmac = (id: string, key: Buffer, normalized: string) =>
    `${id}:${createHmac('sha256', key).update(normalized, 'utf8').digest('hex')}`;

  return {
    keyId: options.current,
    searchKeyId: options.search.current,
    staleFormats: [LEGACY_FORMAT],
    encrypt(plaintext, context) {
      try {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv('aes-256-gcm', currentKey, iv, {
          authTagLength: TAG_BYTES,
        });
        cipher.setAAD(aad(context, FORMAT));
        const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const sealed = Buffer.concat([iv, body, cipher.getAuthTag()]);
        return Promise.resolve(FORMAT + sealed.toString('base64url'));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    decrypt(encryptedValue, keyId, context) {
      if (keyId === PLAINTEXT) return Promise.resolve(encryptedValue);
      const fail = () => new PiiDecryptFailed({ ref: context?.ref ?? '', keyId });
      const key = keys.get(keyId);
      const format = [FORMAT, LEGACY_FORMAT].find((f) => encryptedValue.startsWith(f));
      if (!key || !format) return Promise.reject(fail());
      const sealed = Buffer.from(encryptedValue.slice(format.length), 'base64url');
      if (sealed.length < IV_BYTES + TAG_BYTES) return Promise.reject(fail());
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(aad(context, format));
        decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
        const plain = Buffer.concat([
          decipher.update(sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES)),
          decipher.final(),
        ]);
        return Promise.resolve(plain.toString('utf8'));
      } catch (cause) {
        return Promise.reject(new PiiDecryptFailed({ ref: context?.ref ?? '', keyId }, { cause }));
      }
    },
    lookupHash(normalized) {
      return Promise.resolve(hmac(options.search.current, currentSearch, normalized));
    },
    lookupHashes(normalized) {
      // Rows not yet rekeyed after encryption was turned on still carry the plaintext cipher's
      // unkeyed SHA-256; matching it keeps search working until `rekeyPii` replaces them.
      return Promise.resolve([
        ...[...searchKeys].map(([id, key]) => hmac(id, key, normalized)),
        createHash('sha256').update(normalized, 'utf8').digest('hex'),
      ]);
    },
  };
}

/** Platform is installed in production with no PII cipher. */
export const PiiCipherRequired = defineError<{ option: string }>('PII_CIPHER_REQUIRED', {
  status: 500,
  message: 'A PII cipher is required in production; set {option}.',
});

export interface PlatformPiiOptions {
  /** Encrypts the PII store, usually `aesGcmCipher(…)`. */
  readonly cipher?: PiiCipher;
  /**
   * Allows `NODE_ENV=production` without a cipher. Personal data is then stored in plain text;
   * use it only where the data is not real.
   */
  readonly allowPlaintext?: boolean;
}

/** Refuses a production start without a cipher, unless plain text is allowed. */
export function checkPiiOptions(options: PlatformPiiOptions | undefined): void {
  if (options?.cipher || options?.allowPlaintext) return;
  if (process.env.NODE_ENV !== 'production') return;
  throw new PiiCipherRequired(
    { option: 'platform({ pii: { cipher } })' },
    {
      cause: new Error(
        'Personal data would be stored without encryption. Pass platform({ pii: { cipher: aesGcmCipher(…) } }), or pii: { allowPlaintext: true } where the data is not real.',
      ),
    },
  );
}
