// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { DatabaseAdapter } from './db.js';
import { isRetryable, pgErrorCode, sleep } from './db.js';
import {
  CallDepthExceeded,
  Conflict,
  Forbidden,
  Internal,
  isCounterbookError,
  NumberingSeriesUnknown,
  OrganizationMismatch,
  OrganizationRequired,
  PluginNotDependency,
  ValidationFailed,
  ValueOutOfRange,
} from './errors.js';
import { createHttpHandler } from './http.js';
import type { BetterAuthLike, HttpOptions } from './http.js';
import {
  assertIdempotencyKey,
  claimIdempotencyKey,
  cleanupIdempotency,
  completeIdempotencyKey,
} from './idempotency.js';
import { uuidv7 } from './ids.js';
import type { LogLevel } from './logger.js';
import { consoleLogger } from './logger.js';
import type { MigrateOptions, MigrationReport, MigrationStatus } from './migrate.js';
import { migrate, migrationStatus, seed } from './migrate.js';
import { cleanupOutbox, Dispatcher, insertEvent } from './outbox.js';
import type { DispatcherOptions, EventLag } from './outbox.js';
import type {
  Actor,
  AnyPgDatabase,
  AsyncListenerContext,
  AuditRecordInput,
  CallContext,
  DbTransaction,
  AnySchema,
  EmittedEvent,
  EntryApi,
  EventDefinition,
  ExtensionPointRef,
  Logger,
  NumberingOptions,
  PiiApi,
  PluginDefinition,
  PluginRef,
  ScopeRef,
  ServiceContext,
  ServiceMap,
  TransactionGroup,
} from './plugin.js';
import { defaultNumberingProvider, isoDate } from './numbering.js';
import { createPiiApi, plaintextCipher, plaintextWarning } from './pii.js';
import {
  auditSinkPoint,
  authorizerPoint,
  loggerPoint,
  numberingProviderPoint,
  piiCipherPoint,
  piiErased,
} from './points.js';
import { CORE_ID, buildRegistry } from './registry.js';
import type { RegisteredService, Registry } from './registry.js';

const MAX_DEPTH = 32;
const DAY_MS = 86_400_000;

export interface CoreConfig<P extends readonly PluginDefinition[]> {
  readonly database: DatabaseAdapter;
  readonly plugins: P;
  readonly auth?: BetterAuthLike;
  readonly http?: HttpOptions;
  readonly idempotency?: { readonly retentionMs?: number };
  readonly outbox?: { readonly retentionMs?: number };
  readonly events?: DispatcherOptions;
  readonly migrations?: {
    readonly requiredTables?: readonly string[];
  };
  readonly maxRetries?: number;
  readonly logLevel?: LogLevel;
}

export type ApiOf<P extends readonly PluginDefinition[]> = {
  [K in P[number] as K['id']]: NonNullable<K['services']> extends ServiceMap
    ? EntryApi<NonNullable<K['services']>>
    : Record<string, never>;
};

/** A registered service, as `core.services()` lists it. */
export interface ServiceInfo {
  /** `<pluginId>.<key>`, the name `core.call` takes. */
  readonly name: string;
  readonly pluginId: string;
  readonly key: string;
  readonly permission: string;
  readonly kind: 'mutation' | 'query';
  readonly scope: 'organization' | 'global';
  /** The permission must be held organization-wide. */
  readonly organizationWide: boolean;
  readonly input: AnySchema;
  /** The HTTP endpoints that reach it, if any. */
  readonly endpoints: readonly { readonly method: string; readonly path: string }[];
}

export interface Core<P extends readonly PluginDefinition[] = readonly PluginDefinition[]> {
  readonly api: ApiOf<P>;
  /** Every registered service, sorted by name; for tooling such as the isolation suite. */
  services(): readonly ServiceInfo[];
  readonly plugins: readonly PluginDefinition[];
  readonly db: AnyPgDatabase;
  transaction<T>(callCtx: CallContext, fn: (ctx: CallContext) => Promise<T>): Promise<T>;
  call(service: string, input: unknown, callCtx: CallContext): Promise<unknown>;
  handler(request: Request): Promise<Response>;
  extensions<T>(point: ExtensionPointRef<T>): T[];
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly events: {
    drain(options?: { ignoreBackoff?: boolean; waitForHorizonMs?: number }): Promise<number>;
    cleanup(): Promise<number>;
    lag(): Promise<EventLag>;
  };
  readonly idempotency: {
    cleanup(): Promise<number>;
  };
  migrate(options?: MigrateOptions): Promise<MigrationReport>;
  migrationStatus(): Promise<MigrationStatus>;
  seed(): Promise<void>;
}

interface GroupState {
  readonly tx: DbTransaction;
  readonly organizationId: string;
  open: boolean;
  emitted: boolean;
}

interface CallState {
  readonly tx: DbTransaction;
  readonly actor: Actor;
  readonly organizationId: string;
  readonly scopes: readonly ScopeRef[];
  readonly idempotencyKey: string | undefined;
  readonly callId: string;
  readonly depth: number;
  readonly internal: boolean;
  readonly service: RegisteredService;
  readonly pending: Set<Promise<unknown>>;
  readonly root: { emitted: boolean };
  /** PII subjects the entry call touched (kept on its idempotency record). */
  readonly personalDataSubjects: Set<string>;
}

export function createCore<const P extends readonly PluginDefinition[]>(
  config: CoreConfig<P>,
): Core<P> {
  const registry = buildRegistry(config.plugins);
  const db = config.database.db;
  const baseLog = registry.extensions(loggerPoint)[0] ?? consoleLogger(config.logLevel ?? 'info');
  const authorizer = registry.extensions(authorizerPoint)[0];
  if (!authorizer) throw new Error('unreachable: authorizer validated by buildRegistry');
  const auditSink = registry.extensions(auditSinkPoint)[0];
  const numberingProvider =
    registry.extensions(numberingProviderPoint)[0] ?? defaultNumberingProvider;
  const contributedCipher = registry.extensions(piiCipherPoint)[0];
  const piiCipher = contributedCipher ?? plaintextCipher;
  const warnPlaintext = contributedCipher ? undefined : plaintextWarning(baseLog);
  const idempotencyRetention = config.idempotency?.retentionMs ?? 30 * DAY_MS;
  const outboxRetention = config.outbox?.retentionMs ?? 7 * DAY_MS;
  const maxRetries = config.maxRetries ?? 3;
  const groups = new WeakMap<TransactionGroup, GroupState>();

  function parseWith(schema: z.ZodType, value: unknown): unknown {
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    throw new ValidationFailed({
      issues: r.error.issues.map((i) => ({
        path: i.path.map((p) => (typeof p === 'symbol' ? String(p) : p)),
        message: i.message,
        code: i.code,
      })),
    });
  }

  function track<T>(state: CallState, promise: Promise<T>): Promise<T> {
    state.pending.add(promise);
    promise.then(
      () => state.pending.delete(promise),
      () => state.pending.delete(promise),
    );
    return promise;
  }

  function assertSettled(state: CallState, where: string): void {
    if (state.pending.size > 0) {
      throw new Internal({
        reason: `${where} returned while ${state.pending.size} emit/audit/plugin call(s) were not awaited`,
      });
    }
  }

  async function scoped<T>(
    state: CallState,
    where: string,
    fn: (child: CallState) => Promise<T>,
  ): Promise<T> {
    const child: CallState = { ...state, pending: new Set() };
    const result = await fn(child);
    assertSettled(child, where);
    return result;
  }

  async function setOrganization(tx: DbTransaction, organizationId: string): Promise<void> {
    if (organizationId) {
      await tx.execute(sql`SELECT set_config('oc.organization_id', ${organizationId}, true)`);
    }
  }

  function makeContext(state: CallState, pluginId: string): ServiceContext {
    const log = baseLog.child({
      callId: state.callId,
      service: state.service.name,
      plugin: pluginId,
    });
    const ctx: ServiceContext = {
      tx: state.tx,
      actor: state.actor,
      organizationId: state.organizationId,
      scopes: state.scopes,
      idempotencyKey: state.idempotencyKey,
      callId: state.callId,
      depth: state.depth,
      internal: state.internal,
      service: state.service.name,
      pluginId,
      log,
      extensionFields: registry.extensionFields,
      extensions: <T>(point: ExtensionPointRef<T>) => registry.extensions(point),
      plugin: (ref) => internalApi(state, pluginId, ref) as never,
      emit: (event, payload) => track(state, emit(state, pluginId, event, payload)),
      audit: (record) => track(state, audit(state, pluginId, record)),
      numbering: {
        next: (seriesId, options) => track(state, nextNumber(state, seriesId, options)),
      },
      pii: trackedPii(
        state,
        createPiiApi({
          tx: state.tx,
          organizationId: state.organizationId,
          cipher: piiCipher,
          warnPlaintext,
          actor: state.actor,
          callId: state.callId,
          noteSubjects: (keys) => {
            for (const key of keys) state.personalDataSubjects.add(key);
          },
          afterErasure: (notice) => emit(state, CORE_ID, piiErased, notice),
        }),
      ),
      can: (permission) => track(state, can(state, permission)),
      permissionCatalogue: () => registry.permissions,
    };
    return ctx;
  }

  function trackedPii(state: CallState, api: PiiApi): PiiApi {
    return {
      put: (input) => track(state, api.put(input)),
      replace: (ref, value) => track(state, api.replace(ref, value)),
      get: (refs) => track(state, api.get(refs)),
      findBySearch: (field, value) => track(state, api.findBySearch(field, value)),
      erase: (refs) => track(state, api.erase(refs)),
      eraseSubject: (subjectType, subjectId, options) =>
        track(state, api.eraseSubject(subjectType, subjectId, options)),
      keyStatus: () => track(state, api.keyStatus()),
      rekey: (options) => track(state, api.rekey(options)),
    };
  }

  async function nextNumber(
    state: CallState,
    seriesId: string,
    options: NumberingOptions = {},
  ): Promise<string> {
    const series = registry.numberingSeries.get(seriesId);
    if (!series) throw new NumberingSeriesUnknown({ series: seriesId });
    return numberingProvider.next({
      tx: state.tx,
      organizationId: state.organizationId,
      series,
      date: isoDate(options.date),
      tokens: options.tokens ?? {},
    });
  }

  async function can(state: CallState, permission: string): Promise<boolean> {
    const allowed = await authorizer?.check({
      actor: state.actor,
      organizationId: state.organizationId,
      scopes: state.scopes,
      permission,
      service: state.service.name,
      input: undefined,
      tx: state.tx,
      organizationWide: false,
    });
    return allowed === true;
  }

  function internalApi(
    state: CallState,
    caller: string,
    ref: PluginRef,
  ): Record<string, (input: unknown) => Promise<unknown>> {
    if (!registry.canCall(caller, ref.id)) {
      throw new PluginNotDependency({ caller, target: ref.id });
    }
    const target = registry.pluginById.get(ref.id);
    const api: Record<string, (input: unknown) => Promise<unknown>> = {};
    for (const key of Object.keys(target?.services ?? {})) {
      const service = registry.services.get(`${ref.id}.${key}`);
      if (!service) continue;
      api[key] = (input) => track(state, internalCall(state, service, input));
    }
    return api;
  }

  async function internalCall(
    parent: CallState,
    service: RegisteredService,
    input: unknown,
  ): Promise<unknown> {
    const depth = parent.depth + 1;
    if (depth > MAX_DEPTH) throw new CallDepthExceeded({ depth, service: service.name });
    const state: CallState = {
      ...parent,
      depth,
      internal: true,
      service,
      pending: new Set(),
    };
    const parsed = parseWith(service.def.input, input);
    return runService(state, parsed);
  }

  async function emit(
    state: CallState,
    pluginId: string,
    event: EventDefinition,
    payload: unknown,
  ): Promise<void> {
    const registered = registry.events.get(event.type);
    if (registered?.def !== event) {
      throw new Internal({ reason: `Unknown event type "${event.type}"` });
    }
    if (registered.pluginId !== pluginId) {
      throw new Internal({
        reason: `Plugin "${pluginId}" may not emit "${event.type}" (owned by "${registered.pluginId}")`,
      });
    }
    if (!state.organizationId) throw new OrganizationRequired({ service: state.service.name });
    const parsed = parseWith(event.schema, payload);
    const inserted = await insertEvent(state.tx, registry, {
      type: event.type,
      version: event.version,
      organizationId: state.organizationId,
      payload: parsed,
      actor: state.actor,
      callId: state.callId,
    });
    state.root.emitted = true;
    const emitted: EmittedEvent = {
      id: inserted.id,
      type: inserted.type,
      version: inserted.version,
      organizationId: inserted.organizationId,
      payload: parsed,
      actor: inserted.actor,
      callId: inserted.callId,
      occurredAt: inserted.occurredAt,
    };
    for (const listener of registry.syncListeners(event.type)) {
      await scoped(
        { ...state, internal: true },
        `sync listener ${listener.pluginId}:${listener.item.id}`,
        (child) => listener.item.handler(emitted as never, makeContext(child, listener.pluginId)),
      );
    }
  }

  async function audit(
    state: CallState,
    pluginId: string,
    record: AuditRecordInput,
  ): Promise<void> {
    if (!auditSink) {
      baseLog.debug('audit (no AuditSink installed)', { callId: state.callId, ...record });
      return;
    }
    await auditSink.record(record, {
      tx: state.tx,
      actor: state.actor,
      organizationId: state.organizationId,
      callId: state.callId,
      service: state.service.name,
      pluginId,
    });
  }

  async function runService(state: CallState, parsedInput: unknown): Promise<unknown> {
    const { service } = state;
    let input = parsedInput;
    for (const hook of registry.beforeHooks(service.name)) {
      const replaced = await scoped(
        state,
        `before hook of ${hook.pluginId} on ${service.name}`,
        (child) => hook.item.handler(input, makeContext(child, hook.pluginId)),
      );
      if (replaced !== undefined) input = parseWith(service.def.input, replaced);
    }
    const raw: unknown = await scoped(state, `handler ${service.name}`, (child) =>
      service.def.handler(input, makeContext(child, service.pluginId)),
    );
    const parsed = service.def.output.safeParse(raw);
    if (!parsed.success) {
      baseLog.error('service output failed validation', {
        service: service.name,
        issues: parsed.error.issues,
      });
      throw new Internal({ reason: `Output of ${service.name} failed validation` });
    }
    const output: unknown = parsed.data;
    for (const hook of registry.afterHooks(service.name)) {
      await scoped(state, `after hook of ${hook.pluginId} on ${service.name}`, (child) =>
        hook.item.handler({ input, output }, makeContext(child, hook.pluginId)),
      );
    }
    return output;
  }

  async function runEntry(
    tx: DbTransaction,
    service: RegisteredService,
    input: unknown,
    callCtx: CallContext,
    organizationId: string,
    root: { emitted: boolean },
    setOrg: boolean,
  ): Promise<unknown> {
    if (setOrg) await setOrganization(tx, organizationId);
    const parsed = parseWith(service.def.input, input);
    const state: CallState = {
      tx,
      actor: callCtx.actor,
      organizationId,
      scopes: callCtx.scopes ?? [],
      idempotencyKey: callCtx.idempotencyKey,
      callId: uuidv7(),
      depth: 0,
      internal: false,
      service,
      pending: new Set(),
      root,
      personalDataSubjects: new Set(),
    };
    const allowed = await authorizer?.check({
      actor: state.actor,
      organizationId,
      scopes: state.scopes,
      permission: service.def.permission,
      service: service.name,
      input: parsed,
      tx,
      organizationWide: service.def.organizationWide === true,
    });
    if (allowed !== true) {
      throw new Forbidden({ permission: service.def.permission, service: service.name });
    }
    const key = service.def.kind === 'mutation' ? callCtx.idempotencyKey : undefined;
    if (key !== undefined && organizationId) {
      const claim = await claimIdempotencyKey(tx, {
        organizationId,
        key,
        service: service.name,
        actor: state.actor,
        input: parsed,
        retentionMs: idempotencyRetention,
      });
      if (claim.kind === 'replay') return claim.output;
    }
    const output = await runService(state, parsed);
    if (key !== undefined && organizationId) {
      await completeIdempotencyKey(tx, {
        organizationId,
        key,
        output,
        personalDataSubjects: [...state.personalDataSubjects],
      });
    }
    return output;
  }

  function validateCallContext(service: RegisteredService, callCtx: CallContext): string {
    const given = callCtx as Partial<CallContext> | undefined;
    if (!given?.actor) {
      throw new ValidationFailed({
        issues: [{ path: ['actor'], message: 'An actor is required', code: 'invalid_type' }],
      });
    }
    if (callCtx.idempotencyKey !== undefined) assertIdempotencyKey(callCtx.idempotencyKey);
    const organizationId = callCtx.organizationId ?? '';
    if (!organizationId && service.def.scope !== 'global') {
      throw new OrganizationRequired({ service: service.name });
    }
    return organizationId;
  }

  function mapDatabaseError(err: unknown): unknown {
    if (isCounterbookError(err)) return err;
    const code = pgErrorCode(err);
    if (code === '23505') return new Conflict({ reason: 'unique_violation' }, { cause: err });
    if (code === '23503') return new Conflict({ reason: 'foreign_key_violation' }, { cause: err });
    // Out of range for the column: a client problem, never a 500. No value goes into params.
    if (code === '22003') return new ValueOutOfRange({ reason: 'numeric' }, { cause: err });
    if (code === '22008') return new ValueOutOfRange({ reason: 'datetime' }, { cause: err });
    if (code === '22001') return new ValueOutOfRange({ reason: 'length' }, { cause: err });
    return err;
  }

  async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt < maxRetries && isRetryable(err)) {
          await sleep(Math.round(20 * 2 ** attempt * (0.5 + Math.random())));
          continue;
        }
        throw mapDatabaseError(err);
      }
    }
  }

  async function entryCall(name: string, input: unknown, callCtx: CallContext): Promise<unknown> {
    const service = registry.services.get(name);
    if (!service) throw new Internal({ reason: `Unknown service "${name}"` });
    const organizationId = validateCallContext(service, callCtx);

    if (callCtx.group) {
      const group = groups.get(callCtx.group);
      if (!group?.open)
        throw new Internal({ reason: 'The transaction group has already finished' });
      if (organizationId !== group.organizationId) {
        throw new OrganizationMismatch({
          expected: group.organizationId,
          received: organizationId,
        });
      }
      return runEntry(group.tx, service, input, callCtx, organizationId, group, false);
    }

    const root = { emitted: false };
    const result = await withRetries(() => {
      root.emitted = false;
      return db.transaction(
        (tx) => runEntry(tx, service, input, callCtx, organizationId, root, true),
        {
          isolationLevel: 'read committed',
          // A query cannot write: every write goes through a mutation, and so through the
          // idempotency store and the audit.
          accessMode: service.def.kind === 'query' ? 'read only' : 'read write',
        },
      );
    });
    if (root.emitted && dispatcher.started) dispatcher.wake();
    return result;
  }

  async function transaction<T>(
    callCtx: CallContext,
    fn: (ctx: CallContext) => Promise<T>,
  ): Promise<T> {
    if (callCtx.group) return fn(callCtx);
    const organizationId = callCtx.organizationId;
    if (!organizationId) throw new OrganizationRequired({ service: 'core.transaction' });
    const flags = { emitted: false };
    const result = await withRetries(() =>
      db.transaction(
        async (tx) => {
          await setOrganization(tx, organizationId);
          const token = Object.freeze({}) as TransactionGroup;
          const state: GroupState = { tx, organizationId, open: true, emitted: false };
          groups.set(token, state);
          try {
            const value = await fn({ ...callCtx, group: token });
            flags.emitted = state.emitted;
            return value;
          } finally {
            state.open = false;
          }
        },
        { isolationLevel: 'read committed' },
      ),
    );
    if (flags.emitted && dispatcher.started) dispatcher.wake();
    return result;
  }

  function entryApiFor(
    pluginId: string,
    callCtx: () => CallContext,
  ): Record<string, (input: unknown) => Promise<unknown>> {
    const target = registry.pluginById.get(pluginId);
    const api: Record<string, (input: unknown) => Promise<unknown>> = {};
    for (const key of Object.keys(target?.services ?? {})) {
      api[key] = (input) => entryCall(`${pluginId}.${key}`, input, callCtx());
    }
    return api;
  }

  const dispatcher = new Dispatcher(
    db,
    registry,
    (listener, event: EmittedEvent, attempt): AsyncListenerContext => ({
      attempt,
      log: baseLog.child({ listener: listener.id, eventId: event.id }),
      extensions: <T>(point: ExtensionPointRef<T>) => registry.extensions(point),
      plugin: (ref) => {
        if (!registry.canCall(listener.pluginId, ref.id)) {
          throw new PluginNotDependency({ caller: listener.pluginId, target: ref.id });
        }
        return entryApiFor(ref.id, () => ({
          actor: { type: 'system', reason: `listener:${listener.id}` },
          organizationId: event.organizationId,
        })) as never;
      },
    }),
    baseLog.child({ component: 'dispatcher' }),
    config.events,
  );

  const api: Record<
    string,
    Record<string, (input: unknown, ctx: CallContext) => Promise<unknown>>
  > = {};
  for (const plugin of registry.plugins) {
    const methods: Record<string, (input: unknown, ctx: CallContext) => Promise<unknown>> = {};
    for (const key of Object.keys(plugin.services ?? {})) {
      methods[key] = (input, ctx) => entryCall(`${plugin.id}.${key}`, input, ctx);
    }
    api[plugin.id] = methods;
  }

  const serviceInfos: readonly ServiceInfo[] = [...registry.services.values()]
    .map((s) => ({
      name: s.name,
      pluginId: s.pluginId,
      key: s.key,
      permission: s.def.permission,
      kind: s.def.kind,
      scope: s.def.scope ?? 'organization',
      organizationWide: s.def.organizationWide === true,
      input: s.def.input,
      endpoints: registry.endpoints
        .filter((e) => e.pluginId === s.pluginId && e.endpoint.service === s.key)
        .map((e) => ({ method: e.endpoint.method, path: e.endpoint.path })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const core: Core<P> = {
    api: api as unknown as ApiOf<P>,
    services: () => serviceInfos,
    plugins: registry.plugins,
    db,
    transaction,
    call: entryCall,
    handler: createHttpHandler({
      registry,
      call: entryCall,
      auth: config.auth,
      options: config.http,
      log: baseLog.child({ component: 'http' }),
    }),
    extensions: <T>(point: ExtensionPointRef<T>) => registry.extensions(point),
    start: () => dispatcher.start(),
    stop: () => dispatcher.stop(),
    events: {
      drain: (options) => dispatcher.drain(options),
      cleanup: () => cleanupOutbox(db, outboxRetention),
      lag: () => dispatcher.lag(),
    },
    idempotency: {
      cleanup: () => cleanupIdempotency(db),
    },
    migrate: (options) =>
      migrate(db, registry, {
        log: baseLog.child({ component: 'migrate' }),
        requiredTables:
          config.migrations?.requiredTables ??
          (config.auth ? ['user', 'session', 'organization', 'member'] : []),
        ...options,
      }),
    migrationStatus: () => migrationStatus(db, registry),
    seed: () => seed(db, registry, baseLog.child({ component: 'seed' })),
  };
  return core;
}

export type { Logger, Registry };
