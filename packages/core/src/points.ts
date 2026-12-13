// SPDX-License-Identifier: MIT
import type {
  Actor,
  AuditRecordInput,
  DbTransaction,
  EmittedEvent,
  Logger,
  NumberingSeriesDefinition,
  ScopeRef,
} from './plugin.js';
import { defineEvent, extensionPoint } from './plugin.js';
import { z } from 'zod';

export interface AuthorizationRequest {
  readonly actor: Actor;
  readonly organizationId: string;
  readonly scopes: readonly ScopeRef[];
  readonly permission: string;
  readonly service: string;
  readonly input: unknown;
  readonly tx: DbTransaction;
  /**
   * Set when the service declares `organizationWide`: allow only a principal holding `permission`
   * organization-wide, whatever scopes the call names. Authorizers with scoped grants must honour it.
   */
  readonly organizationWide?: boolean;
}

export interface Authorizer {
  check(request: AuthorizationRequest): Promise<boolean>;
}

export interface AuditContext {
  readonly tx: DbTransaction;
  readonly actor: Actor;
  readonly organizationId: string;
  readonly callId: string;
  readonly service: string;
  readonly pluginId: string;
}

export interface AuditSink {
  record(record: AuditRecordInput, ctx: AuditContext): Promise<void>;
}

export interface EventTransport {
  readonly id: string;
  deliver(event: EmittedEvent): Promise<void>;
}

export const authorizerPoint = extensionPoint<Authorizer>('core.authorizer', {
  cardinality: 'one',
});
export const auditSinkPoint = extensionPoint<AuditSink>('core.auditSink', {
  cardinality: 'optional-one',
});
export const eventTransportsPoint = extensionPoint<EventTransport>('core.eventTransports', {
  cardinality: 'many',
});
export const loggerPoint = extensionPoint<Logger>('core.logger', {
  cardinality: 'optional-one',
});

export interface NumberingRequest {
  readonly tx: DbTransaction;
  readonly organizationId: string;
  readonly series: NumberingSeriesDefinition;
  readonly date: string;
  readonly tokens: Readonly<Record<string, string>>;
}

export interface NumberingProvider {
  next(request: NumberingRequest): Promise<string>;
}

/** Where a value is stored: a cipher binds its encryptedValue to it. */
export interface PiiCipherContext {
  readonly organizationId: string;
  /** The `personal_data` id. */
  readonly ref: string;
}

export interface PiiCipher {
  /** The key new values are encrypted with; stored on each row as `encryption_key_id`. */
  readonly keyId: string;
  /**
   * The search key new hashes are made with, when hashes carry their key id as a
   * `<searchKeyId>:` prefix. `ctx.pii.rekey` then also rewrites hashes made with another key.
   */
  readonly searchKeyId?: string;
  encrypt(plaintext: string, context?: PiiCipherContext): Promise<string>;
  decrypt(encryptedValue: string, keyId: string, context?: PiiCipherContext): Promise<string>;
  lookupHash(normalized: string): Promise<string>;
  /**
   * Every hash a stored value of this normalized form may have (the current and retired search
   * keys), so search keeps working while a rotation runs. Default: `[lookupHash(normalized)]`.
   */
  lookupHashes?(normalized: string): Promise<readonly string[]>;
  /**
   * Prefixes of stored values in an older format this cipher still reads. `ctx.pii.rekey`
   * rewrites such values even under the current key, and `keyStatus` counts them.
   */
  readonly staleFormats?: readonly string[];
}

export const numberingProviderPoint = extensionPoint<NumberingProvider>('core.numberingProvider', {
  cardinality: 'optional-one',
});
export const piiCipherPoint = extensionPoint<PiiCipher>('core.piiCipher', {
  cardinality: 'optional-one',
});

export const corePoints = [
  authorizerPoint,
  auditSinkPoint,
  eventTransportsPoint,
  loggerPoint,
  numberingProviderPoint,
  piiCipherPoint,
];

export const piiErased = defineEvent({
  type: 'core.pii.erased',
  version: 1,
  schema: z.object({
    erasureId: z.string(),
    subjectType: z.string(),
    subjectId: z.string(),
    fields: z.number().int(),
  }),
});

export const deliveryFailed = defineEvent({
  type: 'core.delivery.failed',
  version: 1,
  schema: z.object({
    listenerId: z.string(),
    eventId: z.string(),
    eventType: z.string(),
    attempts: z.number().int(),
    lastError: z.string(),
  }),
});
