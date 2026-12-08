// SPDX-License-Identifier: MIT
import semver from 'semver';
import { CoreConfigInvalid, ValidationFailed } from './errors.js';
import type {
  AfterHookRegistration,
  AsyncListenerRegistration,
  BeforeHookRegistration,
  Contribution,
  EndpointDefinition,
  NumberingSeriesDefinition,
  EventDefinition,
  ExtensionFieldDefinition,
  ExtensionFieldRegistry,
  ExtensionPointRef,
  ParsedExtensionFields,
  PluginDefinition,
  ServiceDefinition,
  SyncListenerRegistration,
} from './plugin.js';
import { formatProblems } from './numbering.js';
import { deliveryFailed, eventTransportsPoint, corePoints, piiErased } from './points.js';
import type { EventTransport } from './points.js';

const PLUGIN_ID = /^[a-z][a-z0-9-]*$/;
export const CORE_ID = 'core';

export interface RegisteredService {
  readonly pluginId: string;
  readonly key: string;
  readonly name: string;
  readonly def: ServiceDefinition;
}

export interface Owned<T> {
  readonly pluginId: string;
  readonly item: T;
  readonly order: number;
}

export interface AsyncListenerEntry {
  readonly id: string;
  readonly pluginId: string;
  readonly eventType: string;
  readonly handler: AsyncListenerRegistration['handler'];
}

export interface PermissionEntry {
  readonly id: string;
  readonly description?: string;
  readonly pluginId: string;
}

export interface Registry {
  readonly plugins: readonly PluginDefinition[];
  readonly pluginById: ReadonlyMap<string, PluginDefinition>;
  readonly services: ReadonlyMap<string, RegisteredService>;
  readonly events: ReadonlyMap<string, { pluginId: string; def: EventDefinition }>;
  beforeHooks(service: string): readonly Owned<BeforeHookRegistration>[];
  afterHooks(service: string): readonly Owned<AfterHookRegistration>[];
  syncListeners(eventType: string): readonly Owned<SyncListenerRegistration>[];
  asyncListeners(eventType: string): readonly AsyncListenerEntry[];
  readonly allAsyncListeners: ReadonlyMap<string, AsyncListenerEntry>;
  extensions<T>(point: ExtensionPointRef<T>): T[];
  readonly extensionFields: ExtensionFieldRegistry;
  readonly endpoints: readonly { pluginId: string; endpoint: EndpointDefinition }[];
  readonly numberingSeries: ReadonlyMap<string, NumberingSeriesDefinition>;
  /** Every permission a plugin declares or a service needs, sorted by id. */
  readonly permissions: readonly PermissionEntry[];
  canCall(caller: string, target: string): boolean;
}

function initOrder(plugins: readonly PluginDefinition[]): PluginDefinition[] | undefined {
  const byId = new Map(plugins.map((p) => [p.id, p]));
  const indegree = new Map(plugins.map((p) => [p.id, 0]));
  const dependents = new Map<string, string[]>();
  for (const p of plugins) {
    for (const dep of Object.keys(p.dependsOn ?? {})) {
      if (!byId.has(dep)) continue;
      indegree.set(p.id, (indegree.get(p.id) ?? 0) + 1);
      dependents.set(dep, [...(dependents.get(dep) ?? []), p.id]);
    }
  }
  const ready = [...indegree].filter(([, d]) => d === 0).map(([id]) => id);
  const out: PluginDefinition[] = [];
  while (ready.length) {
    ready.sort();
    const id = ready.shift() as string;
    out.push(byId.get(id) as PluginDefinition);
    for (const d of dependents.get(id) ?? []) {
      const n = (indegree.get(d) ?? 0) - 1;
      indegree.set(d, n);
      if (n === 0) ready.push(d);
    }
  }
  return out.length === plugins.length ? out : undefined;
}

function matchesTarget(target: string, service: string): boolean {
  if (target === '*') return true;
  if (target.endsWith('.*')) return service.startsWith(target.slice(0, -1));
  return target === service;
}

export function buildRegistry(plugins: readonly PluginDefinition[]): Registry {
  const problems: string[] = [];

  const seen = new Set<string>();
  for (const p of plugins) {
    if (!PLUGIN_ID.test(p.id)) problems.push(`Plugin id "${p.id}" must match ${PLUGIN_ID}`);
    if (p.id === CORE_ID) problems.push('Plugin id "core" is reserved');
    if (seen.has(p.id)) problems.push(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    if (!semver.valid(p.version)) {
      problems.push(`Plugin "${p.id}" has an invalid version "${p.version}"`);
    }
  }
  const byId = new Map(plugins.map((p) => [p.id, p]));

  for (const p of plugins) {
    for (const [dep, range] of Object.entries(p.dependsOn ?? {})) {
      const target = byId.get(dep);
      if (!target) {
        problems.push(`Plugin "${p.id}" depends on "${dep}", which is not installed`);
      } else if (!semver.validRange(range)) {
        problems.push(`Plugin "${p.id}" has an invalid version range for "${dep}": "${range}"`);
      } else if (
        semver.valid(target.version) &&
        !semver.satisfies(target.version, range, { includePrerelease: true })
      ) {
        problems.push(
          `Plugin "${p.id}" needs "${dep}" ${range}, but version ${target.version} is installed`,
        );
      }
    }
  }
  const ordered = initOrder(plugins);
  if (!ordered) problems.push('Plugin dependencies contain a cycle');
  const order = ordered ?? [...plugins].sort((a, b) => a.id.localeCompare(b.id));

  const services = new Map<string, RegisteredService>();
  const permissions = new Map<string, PermissionEntry>();
  const events = new Map<string, { pluginId: string; def: EventDefinition }>([
    [deliveryFailed.type, { pluginId: CORE_ID, def: deliveryFailed }],
    [piiErased.type, { pluginId: CORE_ID, def: piiErased }],
  ]);
  for (const p of order) {
    for (const [key, def] of Object.entries(p.services ?? {})) {
      const name = `${p.id}.${key}`;
      services.set(name, { pluginId: p.id, key, name, def });
      if (!permissions.has(def.permission)) {
        permissions.set(def.permission, { id: def.permission, pluginId: p.id });
      }
      if (!def.permission.startsWith(`${p.id}.`)) {
        problems.push(
          `Service "${name}" has permission "${def.permission}" not prefixed "${p.id}."`,
        );
      }
    }
    for (const perm of p.permissions ?? []) {
      permissions.set(perm.id, {
        id: perm.id,
        ...(perm.description ? { description: perm.description } : {}),
        pluginId: p.id,
      });
      if (!perm.id.startsWith(`${p.id}.`)) {
        problems.push(`Permission "${perm.id}" of plugin "${p.id}" is not prefixed "${p.id}."`);
      }
    }
    for (const def of Object.values(p.events ?? {})) {
      if (!def.type.startsWith(`${p.id}.`) || def.type.split('.').length < 3) {
        problems.push(
          `Event type "${def.type}" of plugin "${p.id}" must look like "${p.id}.<entity>.<verb>"`,
        );
      }
      if (events.has(def.type)) problems.push(`Duplicate event type "${def.type}"`);
      events.set(def.type, { pluginId: p.id, def });
    }
  }

  const before: Owned<BeforeHookRegistration>[] = [];
  const after: Owned<AfterHookRegistration>[] = [];
  let n = 0;
  for (const p of order) {
    for (const h of p.hooks ?? []) {
      const entry = { pluginId: p.id, order: n++ };
      if (h.when === 'before') {
        if (h.target.includes('*')) {
          problems.push(`Before hook of "${p.id}" uses a wildcard target "${h.target}"`);
        } else if (!services.has(h.target)) {
          problems.push(`Before hook of "${p.id}" targets unknown service "${h.target}"`);
        }
        before.push({ ...entry, item: h });
      } else {
        const t = h.target;
        const ok =
          t === '*' ||
          (t.endsWith('.*') && byId.has(t.slice(0, -2))) ||
          (!t.includes('*') && services.has(t));
        if (!ok) problems.push(`After hook of "${p.id}" targets unknown service "${t}"`);
        after.push({ ...entry, item: h });
      }
    }
  }

  const points = new Map<string, { pluginId: string; ref: ExtensionPointRef }>();
  for (const ref of corePoints) points.set(ref.id, { pluginId: CORE_ID, ref });
  for (const p of order) {
    for (const ref of Object.values(p.extensions ?? {})) {
      if (!ref.id.startsWith(`${p.id}.`)) {
        problems.push(`Extension point "${ref.id}" of plugin "${p.id}" is not prefixed "${p.id}."`);
      }
      if (points.has(ref.id)) problems.push(`Duplicate extension point "${ref.id}"`);
      points.set(ref.id, { pluginId: p.id, ref });
    }
  }
  const contributions = new Map<string, { pluginId: string; c: Contribution }[]>();
  for (const p of order) {
    for (const c of p.contributes ?? []) {
      const point = points.get(c.point.id);
      if (!point) {
        problems.push(`Plugin "${p.id}" contributes to unknown extension point "${c.point.id}"`);
        continue;
      }
      if (point.ref.configSchema) {
        const r = point.ref.configSchema.safeParse(c.config);
        if (!r.success) {
          problems.push(
            `Contribution of "${p.id}" to "${c.point.id}" has invalid config: ${r.error.message}`,
          );
        }
      }
      contributions.set(c.point.id, [
        ...(contributions.get(c.point.id) ?? []),
        { pluginId: p.id, c },
      ]);
    }
  }
  for (const { ref } of points.values()) {
    const count = contributions.get(ref.id)?.length ?? 0;
    if (ref.cardinality === 'one' && count !== 1) {
      problems.push(
        ref.id === 'core.authorizer'
          ? `No Authorizer: exactly one plugin must contribute to "core.authorizer" (got ${count}). Install platform, or allowAllAuthorizer() from @counterbook/test-utils in tests.`
          : `Extension point "${ref.id}" needs exactly one contribution (got ${count})`,
      );
    }
    if (ref.cardinality === 'optional-one' && count > 1) {
      problems.push(`Extension point "${ref.id}" accepts at most one contribution (got ${count})`);
    }
  }

  const sync: Owned<SyncListenerRegistration>[] = [];
  const asyncById = new Map<string, AsyncListenerEntry>();
  for (const p of order) {
    for (const l of p.listeners ?? []) {
      const type = l.event === '*' ? '*' : l.event.type;
      if (type !== '*' && !events.has(type)) {
        problems.push(`Listener "${p.id}:${l.id}" listens to unknown event "${type}"`);
      }
      if (l.mode === 'sync') {
        sync.push({ pluginId: p.id, order: n++, item: l });
      } else {
        const id = `${p.id}:${l.id}`;
        if (asyncById.has(id)) problems.push(`Duplicate async listener id "${id}"`);
        asyncById.set(id, {
          id,
          pluginId: p.id,
          eventType: type,
          handler: (event, ctx) => l.handler(event, ctx),
        });
      }
    }
  }
  for (const { pluginId, c } of contributions.get(eventTransportsPoint.id) ?? []) {
    const t = c.implementation as EventTransport;
    const id = `transport:${pluginId}:${t.id}`;
    if (asyncById.has(id)) problems.push(`Duplicate event transport id "${id}"`);
    asyncById.set(id, {
      id,
      pluginId,
      eventType: '*',
      handler: (event) => t.deliver(event),
    });
  }

  const entities = new Set<string>();
  const piiEntities = new Set<string>();
  for (const p of order) {
    for (const e of p.extensibleEntities ?? []) {
      const name = `${p.id}.${typeof e === 'string' ? e : e.name}`;
      entities.add(name);
      if (typeof e !== 'string' && e.pii) piiEntities.add(name);
    }
  }
  const fieldsByEntity = new Map<string, (ExtensionFieldDefinition & { plugin: string })[]>();
  for (const p of order) {
    for (const f of p.extensionFields ?? []) {
      if (!entities.has(f.entity)) {
        problems.push(`Extension field "${p.id}:${f.key}" targets unknown entity "${f.entity}"`);
        continue;
      }
      if (f.pii && !piiEntities.has(f.entity)) {
        problems.push(
          `EXTENSION_FIELD_PII_UNSUPPORTED: extension field "${p.id}:${f.key}" is pii, but "${f.entity}" does not store pii extension fields`,
        );
        continue;
      }
      const list = fieldsByEntity.get(f.entity) ?? [];
      if (list.some((x) => x.plugin === p.id && x.key === f.key)) {
        problems.push(`Duplicate extension field "${p.id}:${f.key}" on "${f.entity}"`);
      }
      list.push({ ...f, plugin: p.id });
      fieldsByEntity.set(f.entity, list);
    }
  }

  const endpoints: { pluginId: string; endpoint: EndpointDefinition }[] = [];
  for (const p of order) {
    for (const e of p.endpoints ?? []) {
      if (!services.has(`${p.id}.${e.service}`)) {
        problems.push(
          `Endpoint ${e.method} ${e.path} of "${p.id}" targets unknown service "${e.service}"`,
        );
      }
      endpoints.push({ pluginId: p.id, endpoint: e });
    }
  }

  const numberingSeries = new Map<string, NumberingSeriesDefinition>();
  for (const p of order) {
    for (const series of p.numberingSeries ?? []) {
      if (!series.id.startsWith(`${p.id}.`)) {
        problems.push(
          `Numbering series "${series.id}" of plugin "${p.id}" is not prefixed "${p.id}."`,
        );
      }
      if (numberingSeries.has(series.id))
        problems.push(`Duplicate numbering series "${series.id}"`);
      for (const problem of formatProblems(series.defaultFormat)) {
        problems.push(`Numbering series "${series.id}": ${problem}`);
      }
      numberingSeries.set(series.id, series);
    }
  }

  if (problems.length) throw new CoreConfigInvalid({ problems });

  const extensionFields: ExtensionFieldRegistry = {
    fields: (entity) => fieldsByEntity.get(entity) ?? [],
    parse: (entity, customFields, options) =>
      parseExtensionFields(
        entity,
        entities,
        fieldsByEntity,
        customFields,
        options?.partial ?? false,
      ),
  };

  const allowedCalls = new Map(
    order.map((p) => [
      p.id,
      new Set([p.id, ...Object.keys(p.dependsOn ?? {}), ...(p.calls ?? [])]),
    ]),
  );
  for (const p of order) {
    for (const caller of p.calledBy ?? []) allowedCalls.get(caller)?.add(p.id);
  }

  return {
    plugins: order,
    pluginById: byId,
    services,
    events,
    beforeHooks: (service) => before.filter((h) => h.item.target === service),
    afterHooks: (service) => after.filter((h) => matchesTarget(h.item.target, service)),
    syncListeners: (type) => sync.filter((l) => l.item.event === '*' || l.item.event.type === type),
    asyncListeners: (type) =>
      [...asyncById.values()].filter((l) => l.eventType === '*' || l.eventType === type),
    allAsyncListeners: asyncById,
    extensions: <T>(point: ExtensionPointRef<T>) =>
      (contributions.get(point.id) ?? []).map((x) => x.c.implementation as T),
    extensionFields,
    endpoints,
    numberingSeries,
    permissions: [...permissions.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    canCall: (caller, target) =>
      caller === CORE_ID || (allowedCalls.get(caller)?.has(target) ?? false),
  };
}

function parseExtensionFields(
  entity: string,
  entities: ReadonlySet<string>,
  fieldsByEntity: ReadonlyMap<string, readonly (ExtensionFieldDefinition & { plugin: string })[]>,
  customFields: unknown,
  partial: boolean,
): ParsedExtensionFields {
  if (!entities.has(entity)) throw new Error(`Entity "${entity}" is not extensible`);
  const issues: { path: (string | number)[]; message: string; code: string }[] = [];
  const input = customFields ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationFailed({
      issues: [{ path: ['customFields'], message: 'Expected an object', code: 'invalid_type' }],
    });
  }
  const fields = fieldsByEntity.get(entity) ?? [];
  const out: Record<string, Record<string, unknown>> = {};
  const pii: { plugin: string; key: string; value: unknown }[] = [];
  for (const [plugin, values] of Object.entries(input as Record<string, unknown>)) {
    const own = fields.filter((f) => f.plugin === plugin);
    if (own.length === 0) {
      issues.push({
        path: ['customFields', plugin],
        message: 'Unknown extension namespace',
        code: 'unrecognized_keys',
      });
      continue;
    }
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      issues.push({
        path: ['customFields', plugin],
        message: 'Expected an object',
        code: 'invalid_type',
      });
      continue;
    }
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      const field = own.find((f) => f.key === key);
      if (!field) {
        issues.push({
          path: ['customFields', plugin, key],
          message: 'Unknown extension field',
          code: 'unrecognized_keys',
        });
        continue;
      }
      const r = field.schema.safeParse(value);
      if (!r.success) {
        for (const i of r.error.issues) {
          issues.push({
            path: [
              'customFields',
              plugin,
              key,
              ...i.path.map((x) => (typeof x === 'symbol' ? String(x) : x)),
            ],
            message: i.message,
            code: i.code,
          });
        }
        continue;
      }
      if (field.pii) pii.push({ plugin, key, value: r.data });
      else (out[plugin] ??= {})[key] = r.data;
    }
  }
  for (const f of partial ? [] : fields) {
    const given = (input as Record<string, Record<string, unknown> | undefined>)[f.plugin]?.[f.key];
    if (given === undefined && !f.schema.safeParse(undefined).success) {
      issues.push({
        path: ['customFields', f.plugin, f.key],
        message: 'Required',
        code: 'invalid_type',
      });
    }
  }
  if (issues.length) throw new ValidationFailed({ issues });
  return { customFields: out, pii };
}
