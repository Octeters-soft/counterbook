// SPDX-License-Identifier: MIT
import {
  and,
  arrayContains,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import { sha256 } from './json.js';
import { uuidv7 } from './ids.js';
import type { Actor, DbTransaction, Logger, PiiApi, PiiKeyStatus, PersonalData } from './plugin.js';
import type { PiiCipher } from './points.js';
import { processedRequest, personalDataErasure, personalData } from './schema.js';

export const plaintextCipher: PiiCipher = {
  keyId: 'plaintext',
  encrypt: (plaintext) => Promise.resolve(plaintext),
  decrypt: (encryptedValue) => Promise.resolve(encryptedValue),
  lookupHash: (normalized) => Promise.resolve(sha256(normalized)),
};

export function normalizeSearch(value: unknown): string {
  return (typeof value === 'string' ? value : JSON.stringify(value)).trim().toLowerCase();
}

export function subjectKey(subjectType: string, subjectId: string): string {
  return `${subjectType}:${subjectId}`;
}

const REKEY_DEFAULT = 500;
const REKEY_MAX = 5000;

/** The search key id of a stored hash: its `<id>:` prefix, or `unkeyed`. */
export function searchKeyIdOf(hash: string): string {
  const at = hash.indexOf(':');
  return at > 0 ? hash.slice(0, at) : 'unkeyed';
}

export interface PersonalDataErasureNotice {
  readonly erasureId: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly fields: number;
}

export function createPiiApi(args: {
  tx: DbTransaction;
  organizationId: string;
  cipher: PiiCipher;
  warnPlaintext: (() => void) | undefined;
  /** The call's actor and id, recorded on an erasure. */
  actor?: Actor;
  callId?: string;
  /** Collects the subjects a call touches, so its idempotency record can be dropped later. */
  noteSubjects?: (keys: readonly string[]) => void;
  /** Runs after an erasure that redacted something (core emits `core.pii.erased`). */
  afterErasure?: (notice: PersonalDataErasureNotice) => Promise<void>;
}): PiiApi {
  const { tx, organizationId, cipher } = args;
  // Values in a format the cipher still reads but no longer writes: `rekey` rewrites them.
  const staleFormat = cipher.staleFormats?.length
    ? or(
        ...cipher.staleFormats.map((prefix) =>
          like(personalData.encryptedValue, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`),
        ),
      )
    : undefined;
  const note = (rows: readonly { subjectType: string; subjectId: string }[]) => {
    if (args.noteSubjects && rows.length) {
      args.noteSubjects(rows.map((r) => subjectKey(r.subjectType, r.subjectId)));
    }
  };
  return {
    async put(input) {
      args.warnPlaintext?.();
      note([input]);
      const id = uuidv7();
      await tx.insert(personalData).values({
        id,
        organizationId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        fieldName: input.field,
        encryptedValue: await cipher.encrypt(JSON.stringify(input.value ?? null), {
          organizationId,
          ref: id,
        }),
        encryptionKeyId: cipher.keyId,
        lookupHash: input.searchable ? await cipher.lookupHash(normalizeSearch(input.value)) : null,
      });
      return id;
    },
    async replace(ref, value) {
      const [row] = await tx
        .select({
          lookupHash: personalData.lookupHash,
          subjectType: personalData.subjectType,
          subjectId: personalData.subjectId,
        })
        .from(personalData)
        .where(and(eq(personalData.id, ref), eq(personalData.organizationId, organizationId)));
      if (!row) return;
      note([row]);
      await tx
        .update(personalData)
        .set({
          encryptedValue: await cipher.encrypt(JSON.stringify(value ?? null), {
            organizationId,
            ref,
          }),
          encryptionKeyId: cipher.keyId,
          lookupHash:
            row.lookupHash === null ? null : await cipher.lookupHash(normalizeSearch(value)),
        })
        .where(
          and(
            eq(personalData.id, ref),
            eq(personalData.organizationId, organizationId),
            isNull(personalData.erasedAt),
          ),
        );
    },
    async get(refs) {
      const out = new Map<string, PersonalData>();
      if (refs.length === 0) return out;
      const rows = await tx
        .select({
          id: personalData.id,
          encryptedValue: personalData.encryptedValue,
          keyId: personalData.encryptionKeyId,
          erasedAt: personalData.erasedAt,
          subjectType: personalData.subjectType,
          subjectId: personalData.subjectId,
        })
        .from(personalData)
        .where(
          and(eq(personalData.organizationId, organizationId), inArray(personalData.id, [...refs])),
        );
      note(rows.filter((r) => r.erasedAt === null));
      for (const row of rows) {
        if (row.erasedAt !== null || row.encryptedValue === null) {
          out.set(row.id, { erased: true });
        } else {
          const plain = await cipher.decrypt(row.encryptedValue, row.keyId, {
            organizationId,
            ref: row.id,
          });
          out.set(row.id, { erased: false, value: JSON.parse(plain) as unknown });
        }
      }
      return out;
    },
    async findBySearch(field, value) {
      const normalized = normalizeSearch(value);
      const hashes = cipher.lookupHashes
        ? await cipher.lookupHashes(normalized)
        : [await cipher.lookupHash(normalized)];
      if (hashes.length === 0) return [];
      const rows = await tx
        .select({ id: personalData.id })
        .from(personalData)
        .where(
          and(
            eq(personalData.organizationId, organizationId),
            eq(personalData.fieldName, field),
            inArray(personalData.lookupHash, [...hashes]),
            isNull(personalData.erasedAt),
          ),
        );
      return rows.map((r) => r.id);
    },
    async erase(refs) {
      if (refs.length === 0) return;
      await tx
        .update(personalData)
        .set({ encryptedValue: null, lookupHash: null, erasedAt: sql`now()` })
        .where(
          and(
            eq(personalData.organizationId, organizationId),
            inArray(personalData.id, [...refs]),
            isNull(personalData.erasedAt),
          ),
        );
    },
    async eraseSubject(subjectType, subjectId, options) {
      const redacted = await tx
        .update(personalData)
        .set({ encryptedValue: null, lookupHash: null, erasedAt: sql`now()` })
        .where(
          and(
            eq(personalData.organizationId, organizationId),
            eq(personalData.subjectType, subjectType),
            eq(personalData.subjectId, subjectId),
            isNull(personalData.erasedAt),
          ),
        )
        .returning({ id: personalData.id });
      if (redacted.length === 0) return 0;
      // Stored responses that showed this subject's data must not be replayed any more.
      await tx
        .update(processedRequest)
        .set({ response: null, erasedAt: sql`now()` })
        .where(
          and(
            eq(processedRequest.organizationId, organizationId),
            arrayContains(processedRequest.personalDataSubjects, [
              subjectKey(subjectType, subjectId),
            ]),
            isNull(processedRequest.erasedAt),
          ),
        );
      const erasureId = uuidv7();
      await tx.insert(personalDataErasure).values({
        id: erasureId,
        organizationId,
        subjectType,
        subjectId,
        reason: options?.reason ?? null,
        actor: args.actor ?? { type: 'system' },
        erasedFields: redacted.length,
        callId: args.callId ?? '',
      });
      await args.afterErasure?.({ erasureId, subjectType, subjectId, fields: redacted.length });
      return redacted.length;
    },
    async keyStatus() {
      const keys = await tx
        .select({ keyId: personalData.encryptionKeyId, values: sql<number>`count(*)::int` })
        .from(personalData)
        .where(and(eq(personalData.organizationId, organizationId), isNull(personalData.erasedAt)))
        .groupBy(personalData.encryptionKeyId)
        .orderBy(personalData.encryptionKeyId);
      const hashes = await tx
        .select({ hash: personalData.lookupHash })
        .from(personalData)
        .where(
          and(
            eq(personalData.organizationId, organizationId),
            isNull(personalData.erasedAt),
            isNotNull(personalData.lookupHash),
          ),
        );
      const bySearchKey = new Map<string, number>();
      for (const { hash } of hashes) {
        if (hash === null) continue;
        const id = searchKeyIdOf(hash);
        bySearchKey.set(id, (bySearchKey.get(id) ?? 0) + 1);
      }
      const [stale] = staleFormat
        ? await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(personalData)
            .where(
              and(
                eq(personalData.organizationId, organizationId),
                isNull(personalData.erasedAt),
                staleFormat,
              ),
            )
        : [{ n: 0 }];
      const status: PiiKeyStatus = {
        staleFormat: stale?.n ?? 0,
        keys,
        searchKeys: [...bySearchKey]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([searchKeyId, values]) => ({ searchKeyId, values })),
      };
      return status;
    },
    async rekey(options) {
      const limit = Math.min(Math.max(Math.trunc(options?.limit ?? REKEY_DEFAULT), 1), REKEY_MAX);
      const stale = and(
        eq(personalData.organizationId, organizationId),
        isNull(personalData.erasedAt),
        or(
          ne(personalData.encryptionKeyId, cipher.keyId),
          staleFormat,
          cipher.searchKeyId === undefined
            ? undefined
            : and(
                isNotNull(personalData.lookupHash),
                notLike(
                  personalData.lookupHash,
                  `${cipher.searchKeyId.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`,
                ),
              ),
        ),
      );
      const rows = await tx
        .select({
          id: personalData.id,
          encryptedValue: personalData.encryptedValue,
          keyId: personalData.encryptionKeyId,
          lookupHash: personalData.lookupHash,
          subjectType: personalData.subjectType,
          subjectId: personalData.subjectId,
        })
        .from(personalData)
        .where(stale)
        .orderBy(asc(personalData.id))
        .limit(limit)
        .for('update', { skipLocked: true });
      for (const row of rows) {
        if (row.encryptedValue === null) continue;
        const context = { organizationId, ref: row.id };
        const plain = await cipher.decrypt(row.encryptedValue, row.keyId, context);
        await tx
          .update(personalData)
          .set({
            encryptedValue: await cipher.encrypt(plain, context),
            encryptionKeyId: cipher.keyId,
            lookupHash:
              row.lookupHash === null
                ? null
                : await cipher.lookupHash(normalizeSearch(JSON.parse(plain) as unknown)),
          })
          .where(eq(personalData.id, row.id));
      }
      const [left] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(personalData)
        .where(stale);
      return { rekeyed: rows.length, remaining: left?.n ?? 0 };
    },
  };
}

export function plaintextWarning(log: Logger): () => void {
  let warned = false;
  return () => {
    if (warned) return;
    warned = true;
    log.warn(
      'Personal data is stored without encryption: no core.piiCipher is installed. Install platform or contribute a cipher before storing real personal data.',
    );
  };
}
