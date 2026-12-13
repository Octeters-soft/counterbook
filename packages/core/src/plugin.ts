// SPDX-License-Identifier: MIT
import type { PgDatabase, PgTransaction } from 'drizzle-orm/pg-core';
import type { z } from 'zod';

/* eslint-disable @typescript-eslint/no-explicit-any */
export type AnyPgDatabase = PgDatabase<any, any, any>;
export type DbTransaction = PgTransaction<any, any, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

export type Actor =
  | { type: 'user'; userId: string; sessionId?: string }
  | { type: 'apiClient'; clientId: string }
  | { type: 'system'; reason: string };

export interface ScopeRef {
  readonly type: string;
  readonly id: string;
}

declare const groupBrand: unique symbol;

export interface TransactionGroup {
  readonly [groupBrand]: true;
}

export interface CallContext {
  readonly actor: Actor;
  readonly organizationId?: string;
  readonly scopes?: readonly ScopeRef[];
  readonly idempotencyKey?: string;
  readonly group?: TransactionGroup;
}

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface AuditRecordInput {
  readonly action: string;
  readonly entity?: { readonly type: string; readonly id: string };
  readonly data?: Record<string, unknown>;
}

export interface ServiceContext {
  readonly tx: DbTransaction;
  readonly actor: Actor;
  readonly organizationId: string;
  readonly scopes: readonly ScopeRef[];
  readonly idempotencyKey?: string | undefined;
  readonly callId: string;
  readonly depth: number;
  readonly internal: boolean;
  readonly service: string;
  readonly pluginId: string;
  plugin<R extends PluginRef>(ref: R): InternalApiOf<R>;
  extensions<T>(point: ExtensionPointRef<T>): T[];
  readonly extensionFields: ExtensionFieldRegistry;
  emit<E extends EventDefinition>(event: E, payload: z.input<E['schema']>): Promise<void>;
  audit(record: AuditRecordInput): Promise<void>;
  readonly log: Logger;
  readonly numbering: NumberingApi;
  readonly pii: PiiApi;
  can(permission: string): Promise<boolean>;
  /** Every permission of the installed plugins, for an authorizer's role editor. */
  permissionCatalogue(): readonly PermissionCatalogueEntry[];
}

export interface PermissionCatalogueEntry {
  readonly id: string;
  readonly description?: string;
  readonly pluginId: string;
}

export interface NumberingSeriesDefinition {
  readonly id: string;
  readonly defaultFormat: string;
  readonly description?: string;
}

export function defineNumberingSeries(def: NumberingSeriesDefinition): NumberingSeriesDefinition {
  return def;
}

export interface NumberingOptions {
  readonly date?: string | Date;
  readonly tokens?: Readonly<Record<string, string>>;
}

export interface NumberingApi {
  next(seriesId: string, options?: NumberingOptions): Promise<string>;
}

export interface PiiPutInput {
  readonly subjectType: string;
  readonly subjectId: string;
  readonly field: string;
  readonly value: unknown;
  readonly searchable?: boolean;
}

export type PersonalData =
  { readonly erased: false; readonly value: unknown } | { readonly erased: true };

export interface PiiApi {
  put(input: PiiPutInput): Promise<string>;
  replace(ref: string, value: unknown): Promise<void>;
  get(refs: readonly string[]): Promise<ReadonlyMap<string, PersonalData>>;
  findBySearch(field: string, value: unknown): Promise<readonly string[]>;
  /** Erases the values behind these refs: the encryptedValue and search hash are cleared for good. */
  erase(refs: readonly string[]): Promise<void>;
  /**
   * Erases every value stored for one subject. When anything was redacted, it writes one
   * `cb_core.personal_data_erasure` row, drops the stored idempotency responses that held the subject's
   * data, and emits `core.pii.erased`. Returns how many values were redacted (0 when the
   * subject was already erased).
   */
  eraseSubject(
    subjectType: string,
    subjectId: string,
    options?: { readonly reason?: string },
  ): Promise<number>;
  /** Counts of this organization's live values per key id and per search key id. */
  keyStatus(): Promise<PiiKeyStatus>;
  /**
   * Re-encrypts up to `limit` live values (default 500, at most 5000) that are not under the
   * cipher's current key or search key. Rows another transaction holds are skipped. Called by
   * platform's `rekeyPii`; plugins do not need it.
   */
  rekey(options?: { readonly limit?: number }): Promise<PiiRekeyResult>;
}

export interface PiiKeyStatus {
  readonly keys: readonly { readonly keyId: string; readonly values: number }[];
  /** `unkeyed` counts hashes without a key prefix (plain SHA-256 from the plaintext cipher). */
  readonly searchKeys: readonly { readonly searchKeyId: string; readonly values: number }[];
  /** Live values in a format the cipher lists as stale; `rekey` rewrites them. */
  readonly staleFormat: number;
}

export interface PiiRekeyResult {
  readonly rekeyed: number;
  readonly remaining: number;
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
export type AnySchema = z.ZodType<any, any>;

export interface ServiceDefinition<
  I extends AnySchema = AnySchema,
  O extends AnySchema = AnySchema,
> {
  readonly input: I;
  readonly output: O;
  readonly permission: string;
  readonly kind: 'mutation' | 'query';
  readonly scope?: 'organization' | 'global';
  /**
   * The permission must be held organization-wide: a grant at a scope, or a named scope, does not
   * satisfy it. For services that act on the whole organization (its members, roles, settings),
   * which a scope-limited holder must not reach.
   */
  readonly organizationWide?: boolean;
  handler(input: z.output<I>, ctx: ServiceContext): Promise<z.input<O>>;
}

export type ServiceMap = Record<string, ServiceDefinition>;

export function defineService<I extends AnySchema, O extends AnySchema>(
  def: ServiceDefinition<I, O>,
): ServiceDefinition<I, O> {
  return def;
}

export type EntryApi<S extends ServiceMap> = {
  [K in keyof S]: (
    input: z.input<S[K]['input']>,
    callCtx: CallContext,
  ) => Promise<z.output<S[K]['output']>>;
};

export type InternalApi<S extends ServiceMap> = {
  [K in keyof S]: (input: z.input<S[K]['input']>) => Promise<z.output<S[K]['output']>>;
};

declare const servicesBrand: unique symbol;

export interface PluginRef<Id extends string = string, S extends ServiceMap = ServiceMap> {
  readonly kind: 'pluginRef';
  readonly id: Id;
  readonly [servicesBrand]?: S;
}

export type InternalApiOf<R> = R extends PluginRef<string, infer S> ? InternalApi<S> : never;

export function pluginRef<Id extends string, S extends ServiceMap>(id: Id): PluginRef<Id, S> {
  return { kind: 'pluginRef', id };
}

export interface EventDefinition<T extends string = string, S extends AnySchema = AnySchema> {
  readonly kind: 'event';
  readonly type: T;
  readonly version: number;
  readonly schema: S;
}

export type EventMap = Record<string, EventDefinition>;

export function defineEvent<T extends string, S extends AnySchema>(def: {
  type: T;
  version: number;
  schema: S;
}): EventDefinition<T, S> {
  return { kind: 'event', ...def };
}

export interface EmittedEvent<P = unknown> {
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly organizationId: string;
  readonly payload: P;
  readonly actor: Actor;
  readonly callId: string;
  readonly occurredAt: Date;
}

export type PayloadOf<E> = E extends EventDefinition<string, infer S> ? z.output<S> : unknown;

export interface AsyncListenerContext {
  plugin<R extends PluginRef>(ref: R): InternalApiOf<R>;
  extensions<T>(point: ExtensionPointRef<T>): T[];
  readonly attempt: number;
  readonly log: Logger;
}

export interface SyncListenerRegistration<E extends EventDefinition = EventDefinition> {
  readonly id: string;
  readonly event: E | '*';
  readonly mode: 'sync';
  handler(event: EmittedEvent<PayloadOf<E>>, ctx: ServiceContext): Promise<void>;
}

export interface AsyncListenerRegistration<E extends EventDefinition = EventDefinition> {
  readonly id: string;
  readonly event: E | '*';
  readonly mode: 'async';
  handler(event: EmittedEvent<PayloadOf<E>>, ctx: AsyncListenerContext): Promise<void>;
}

export type ListenerRegistration = SyncListenerRegistration | AsyncListenerRegistration;

export function defineListener<E extends EventDefinition>(
  def: SyncListenerRegistration<E> | AsyncListenerRegistration<E>,
): ListenerRegistration {
  return def as ListenerRegistration;
}

export interface BeforeHookRegistration {
  readonly target: string;
  readonly when: 'before';
  handler(input: unknown, ctx: ServiceContext): Promise<unknown>;
}

export interface AfterHookRegistration {
  readonly target: string;
  readonly when: 'after';
  handler(args: { input: unknown; output: unknown }, ctx: ServiceContext): Promise<void>;
}

export type HookRegistration = BeforeHookRegistration | AfterHookRegistration;

export type Cardinality = 'one' | 'optional-one' | 'many';

declare const implBrand: unique symbol;

export interface ExtensionPointRef<T = unknown> {
  readonly kind: 'extensionPoint';
  readonly id: string;
  readonly cardinality: Cardinality;
  readonly configSchema?: AnySchema | undefined;
  readonly [implBrand]?: T;
}

export function extensionPoint<T>(
  id: string,
  options: { cardinality: Cardinality; configSchema?: AnySchema },
): ExtensionPointRef<T> {
  return {
    kind: 'extensionPoint',
    id,
    cardinality: options.cardinality,
    configSchema: options.configSchema,
  };
}

export interface Contribution<T = unknown> {
  readonly kind: 'contribution';
  readonly point: ExtensionPointRef<T>;
  readonly implementation: T;
  readonly config?: unknown;
}

export function contribute<T>(
  point: ExtensionPointRef<T>,
  implementation: T,
  config?: unknown,
): Contribution {
  return { kind: 'contribution', point, implementation, config };
}

export type ExtensibleEntity = string | { readonly name: string; readonly pii?: boolean };

export interface ExtensionFieldDefinition {
  readonly entity: string;
  readonly key: string;
  readonly schema: AnySchema;
  readonly pii?: boolean;
}

export function extensionField(def: ExtensionFieldDefinition): ExtensionFieldDefinition {
  return def;
}

export interface ParsedExtensionFields {
  readonly customFields: Record<string, Record<string, unknown>>;
  readonly pii: readonly { plugin: string; key: string; value: unknown }[];
}

export interface ExtensionFieldRegistry {
  parse(
    entity: string,
    customFields: unknown,
    options?: { partial?: boolean },
  ): ParsedExtensionFields;
  fields(entity: string): readonly (ExtensionFieldDefinition & { plugin: string })[];
}

export interface EndpointDefinition {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly service: string;
}

export interface PermissionDefinition {
  readonly id: string;
  readonly description?: string;
}

export interface SeedContext {
  readonly tx: DbTransaction;
  readonly log: Logger;
}

export interface PluginDefinition<
  Id extends string = string,
  S extends ServiceMap = ServiceMap,
  E extends EventMap = EventMap,
> {
  readonly id: Id;
  readonly version: string;
  readonly dependsOn?: Readonly<Record<string, string>>;
  /**
   * Plugins this plugin may call through `ctx.plugin` without depending on them, so without
   * changing the init order or requiring them. For links a host sets up when it configures the
   * plugin (platform's approvals call the families the host lists).
   */
  readonly calls?: readonly string[];
  /** Plugins that may call this plugin through `ctx.plugin` without depending on it. */
  readonly calledBy?: readonly string[];
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly migrations?: { readonly folder: URL };
  readonly services?: S;
  readonly endpoints?: readonly EndpointDefinition[];
  readonly events?: E;
  readonly listeners?: readonly ListenerRegistration[];
  readonly hooks?: readonly HookRegistration[];
  readonly extensions?: Readonly<Record<string, ExtensionPointRef>>;
  readonly contributes?: readonly Contribution[];
  /**
   * Entities other plugins may add fields to. An entity that stores `pii` extension fields
   * (in the PII store, with `storeExtensionPii`) says so with `{ name, pii: true }`; a `pii`
   * field on any other entity is refused at startup.
   */
  readonly extensibleEntities?: readonly ExtensibleEntity[];
  readonly extensionFields?: readonly ExtensionFieldDefinition[];
  readonly permissions?: readonly PermissionDefinition[];
  readonly numberingSeries?: readonly NumberingSeriesDefinition[];
  seed?(ctx: SeedContext): Promise<void>;
}

export function definePlugin<const P extends PluginDefinition>(plugin: P): P {
  return plugin;
}
