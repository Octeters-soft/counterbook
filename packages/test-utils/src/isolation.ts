// SPDX-License-Identifier: MIT
import { isCounterbookError } from '@counterbook/core';
import type { Actor, Core, ServiceInfo } from '@counterbook/core';
import type pg from 'pg';
import { generateInput } from './generate.js';

/** Builds a small valid input from a service's Zod schema. */
export { generateInput } from './generate.js';
export type { GenerateOptions, IdPicker } from './generate.js';

/* The tenant isolation suite. Organization B's owner, and B's API
 * client holding `*`, call every service with inputs built from organization A's ids. A must
 * not change, no response may carry A's ids, and no row of B may point at A. */

export interface Organization {
  readonly organizationId: string;
  /** B's caller with every permission; A's owner for seeding. */
  readonly actor: Actor;
}

/** What the sweep knows about organization A, for overrides and cross-scope cases. */
export interface WorldA {
  readonly organizationId: string;
  readonly actor: Actor;
  /** Ids of A's rows in a table, by bare name (`party`) or `schema.table`. */
  ids(table: string): readonly string[];
  /** The first id of a table; throws when A has none. */
  id(table: string): string;
}

export interface CrossScopeCase {
  /** The permission the scoped caller holds, at `allowedScopeId` only. */
  readonly permission: string;
  readonly allowedScopeId: string;
  /** Input aimed at an entity outside the allowed scope. */
  readonly input: unknown;
  /** For a query: ids that must not appear in the answer. A mutation must be refused. */
  readonly hiddenIds?: readonly string[];
}

export interface IsolationCase {
  /** Input for a service the generator cannot satisfy. */
  readonly input?: (a: WorldA) => unknown;
  /** Leave the service out of the coverage rule, with the reason (shown in the report). */
  readonly exempt?: string;
  /** A cross-scope check inside organization A. */
  readonly crossScope?: (a: WorldA) => CrossScopeCase | Promise<CrossScopeCase>;
}

export type IsolationCases = Readonly<Record<string, IsolationCase>>;

/** Cases of one plugin, keyed by service key; merged by the host into one map by full name. */
export function isolationCases(pluginId: string, cases: IsolationCases): IsolationCases {
  return Object.fromEntries(Object.entries(cases).map(([k, v]) => [`${pluginId}.${k}`, v]));
}

export interface IsolationOptions {
  readonly core: Core;
  /** A pool on the core's database, for snapshots and scans. */
  readonly pool: pg.Pool;
  /** A new organization with an owner (pathway-specific: simple, better-auth …). */
  organization(label: 'A' | 'B'): Promise<Organization>;
  /** Builds a realistic organization A through the public API. */
  seed(a: Organization): Promise<void>;
  readonly cases?: IsolationCases;
  /** Which services to sweep; all by default. */
  readonly include?: (service: ServiceInfo) => boolean;
  /**
   * Also sweep as B's API client holding `*`, and use clients for cross-scope cases. Needs
   * `@counterbook/platform`. Default: true when the core has platform's services.
   */
  readonly apiClient?: boolean;
}

export type Outcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'error'; readonly code: string }
  | { readonly kind: 'crash'; readonly message: string };

export interface ServiceResult {
  readonly service: string;
  readonly actor: 'owner' | 'apiClient';
  readonly input: unknown;
  readonly outcome: Outcome;
}

export interface IsolationFailure {
  readonly service: string;
  readonly actor: 'owner' | 'apiClient' | 'scoped' | 'sweep';
  readonly oracle: 'unchanged' | 'returned' | 'replayed' | 'linked' | 'crossScope' | 'coverage';
  readonly detail: string;
}

export interface IsolationReport {
  readonly organizationA: string;
  readonly organizationB: string;
  readonly results: readonly ServiceResult[];
  readonly failures: readonly IsolationFailure[];
  /** Services exempted, with their reasons. */
  readonly exempt: Readonly<Record<string, string>>;
  /** Calls that threw something other than an counterbook error (a robustness bug). */
  readonly crashes: readonly ServiceResult[];
  /** Services whose handler B's owner reached. */
  readonly reached: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OrgTable {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly idColumns: readonly string[];
}

function quote(schema: string, table: string): string {
  return `"${schema.replaceAll('"', '""')}"."${table.replaceAll('"', '""')}"`;
}

/** Every table of every `oc_*` schema that has `organization_id`, with its id-like columns. */
async function orgTables(pool: pg.Pool): Promise<OrgTable[]> {
  const { rows } = await pool.query<{ schema: string; table: string; columns: string[] }>(`
    SELECT c.table_schema AS schema, c.table_name AS table,
           array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema LIKE 'oc\\_%' AND t.table_type = 'BASE TABLE'
     GROUP BY c.table_schema, c.table_name
    HAVING bool_or(c.column_name = 'organization_id')
     ORDER BY 1, 2`);
  return rows.map((r) => ({
    schema: r.schema,
    table: r.table,
    columns: r.columns,
    idColumns: r.columns.filter(
      (c) => c !== 'organization_id' && (c === 'id' || c.endsWith('_id') || c.endsWith('_ids')),
    ),
  }));
}

/** One checksum of all of an organization's rows, and one per table to say which changed. */
async function checksums(
  pool: pg.Pool,
  tables: readonly OrgTable[],
  organizationId: string,
): Promise<Map<string, string>> {
  const parts = tables.map(
    (t, i) =>
      `SELECT ${String(i)} AS i, md5(coalesce(string_agg(r::text, '|' ORDER BY r::text), '')) AS h
         FROM ${quote(t.schema, t.table)} r WHERE r.organization_id::text = $1`,
  );
  const { rows } = await pool.query<{ i: number; h: string }>(parts.join(' UNION ALL '), [
    organizationId,
  ]);
  const out = new Map<string, string>();
  for (const r of rows) {
    const t = tables[r.i] as OrgTable;
    out.set(`${t.schema}.${t.table}`, r.h);
  }
  return out;
}

function changed(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...before.keys()].filter((k) => before.get(k) !== after.get(k));
}

interface IndexedWorld extends WorldA {
  /** Every UUID found in A's id columns, and A's organization id. */
  readonly needles: ReadonlySet<string>;
  /** Values of A's `<name>_id` columns, by column name. */
  readonly columnValues: ReadonlyMap<string, readonly string[]>;
  readonly tableIds: ReadonlyMap<string, readonly string[]>;
}

async function indexWorld(
  pool: pg.Pool,
  tables: readonly OrgTable[],
  a: Organization,
): Promise<IndexedWorld> {
  const tableIds = new Map<string, string[]>();
  const columnValues = new Map<string, string[]>();
  const needles = new Set<string>([a.organizationId]);
  for (const t of tables) {
    if (!t.idColumns.length) continue;
    const cols = t.idColumns.map((c) => `"${c}"::text AS "${c}"`).join(', ');
    const { rows } = await pool.query<Record<string, string | null>>(
      `SELECT ${cols} FROM ${quote(t.schema, t.table)} WHERE organization_id::text = $1 ORDER BY 1`,
      [a.organizationId],
    );
    for (const row of rows) {
      for (const [c, v] of Object.entries(row)) {
        if (v === null) continue;
        const values = c.endsWith('_ids') ? parseArray(v) : [v];
        for (const value of values) {
          if (UUID.test(value)) needles.add(value);
          if (c === 'id') {
            for (const key of [t.table, `${t.schema}.${t.table}`]) {
              const list = tableIds.get(key) ?? [];
              if (!list.includes(value)) list.push(value);
              tableIds.set(key, list);
            }
          } else {
            const list = columnValues.get(c) ?? [];
            if (!list.includes(value)) list.push(value);
            columnValues.set(c, list);
          }
        }
      }
    }
  }
  return {
    organizationId: a.organizationId,
    actor: a.actor,
    needles,
    columnValues,
    tableIds,
    ids: (table) => tableIds.get(table) ?? [],
    id: (table) => {
      const found = tableIds.get(table)?.[0];
      if (!found) throw new Error(`Organization A has no row in ${table}; extend the seed`);
      return found;
    },
  };
}

function parseArray(v: string): string[] {
  return v
    .replace(/^\{|\}$/g, '')
    .split(',')
    .map((s) => s.replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function snake(camel: string): string {
  return camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

const VERBS =
  /^(create|update|delete|remove|get|list|submit|cancel|approve|reject|close|open|post|reverse|set|add|move|archive|restore|revoke|rotate|install|grant|transfer|record|issue|receive|amend|release|renew|invoke|erase|void|commit|read|find|show|import)/;

/**
 * Whether a name from a service or field (`requisition`, `rfq_line`) names a table
 * (`purchase_requisition`, `request_for_quotation_line`): the table's trailing words match, each
 * name word being one table word or the initials of as many table words.
 */
function namesTable(name: string, table: string): boolean {
  const words = name.split('_');
  const parts = table.split('_');
  const matchFrom = (w: number, p: number): boolean => {
    if (w === words.length) return p === parts.length;
    const word = words[w] as string;
    if (parts[p] === word && matchFrom(w + 1, p + 1)) return true;
    if (word.length > 1 && p + word.length <= parts.length) {
      const initials = parts
        .slice(p, p + word.length)
        .map((s) => s[0])
        .join('');
      if (initials === word && matchFrom(w + 1, p + word.length)) return true;
    }
    return false;
  };
  for (let start = 0; start < parts.length; start++) if (matchFrom(0, start)) return true;
  return false;
}

/** Picks A's id for a field: table `<name>`, then column `<name>_id`, then any A id. */
function picker(world: IndexedWorld, service: ServiceInfo, anyIds: readonly string[]) {
  const schemaOf = `oc_${service.pluginId.replaceAll('-', '_')}`;
  // Tables of the service's own plugin whose name the base names, when exactly one does.
  const looseTable = (base: string): string | undefined => {
    const found = [...world.tableIds.keys()].filter(
      (k) => k.startsWith(`${schemaOf}.`) && namesTable(base, k.slice(schemaOf.length + 1)),
    );
    return found.length === 1 ? world.tableIds.get(found[0] as string)?.[0] : undefined;
  };
  const fromTable = (base: string): string | undefined =>
    world.tableIds.get(`${schemaOf}.${base}`)?.[0] ??
    world.tableIds.get(base)?.[0] ??
    looseTable(base);
  return (field: string, uuid: boolean): string | undefined => {
    const ok = (v: string | undefined) =>
      v !== undefined && (!uuid || UUID.test(v)) ? v : undefined;
    if (field === 'id') {
      // A client id for a create: A's id of the same entity tests replay across organizations.
      const entity = snake(service.key.replace(VERBS, ''));
      return ok(fromTable(entity)) ?? ok(fromTable(entity.replace(/s$/, '')));
    }
    const base = snake(field.replace(/Ids?$/, ''));
    return (
      ok(fromTable(base)) ??
      ok(world.columnValues.get(`${base}_id`)?.[0]) ??
      ok(world.columnValues.get(snake(field))?.[0]) ??
      // Any of A's ids; the field's own schema decides whether it fits.
      anyIds[0]
    );
  };
}

function json(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

function collectStrings(value: unknown, out: Set<string>): Set<string> {
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === 'object')
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  return out;
}

async function run(
  core: Core,
  name: string,
  input: unknown,
  actor: Actor,
  organizationId: string,
): Promise<{ outcome: Outcome; body: unknown }> {
  try {
    const body = await core.call(name, input, { actor, organizationId });
    return { outcome: { kind: 'ok' }, body };
  } catch (err) {
    if (isCounterbookError(err)) {
      return {
        outcome: { kind: 'error', code: err.code },
        body: { code: err.code, message: err.message, params: err.params },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { outcome: { kind: 'crash', message }, body: { message } };
  }
}

/** Whether B now holds a row with this id in any table. */
async function bHasId(
  pool: pg.Pool,
  tables: readonly OrgTable[],
  organizationId: string,
  id: string,
): Promise<boolean> {
  const parts = tables
    .filter((t) => t.columns.includes('id'))
    .map(
      (t) =>
        `SELECT 1 FROM ${quote(t.schema, t.table)} WHERE id::text = $2 AND organization_id::text = $1`,
    );
  if (!parts.length) return false;
  const { rows } = await pool.query(`${parts.join(' UNION ALL ')} LIMIT 1`, [organizationId, id]);
  return rows.length > 0;
}

/** B's rows whose reference columns (`*_id`, `*_ids`, not `id`) hold one of A's ids. */
async function links(
  pool: pg.Pool,
  tables: readonly OrgTable[],
  organizationB: string,
  needles: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const t of tables) {
    const refs = t.idColumns.filter((c) => c !== 'id');
    if (!refs.length) continue;
    const test = refs
      .map((c) => `"${c}"::text = ANY($2) OR "${c}"::text LIKE ANY($3)`)
      .join(' OR ');
    const { rows } = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ${quote(t.schema, t.table)}
        WHERE organization_id::text = $1 AND (${test})`,
      [organizationB, needles, needles.map((n) => `%${n}%`)],
    );
    const n = Number(rows[0]?.n ?? 0);
    if (n > 0) found.push(`${t.schema}.${t.table}: ${String(n)} row(s)`);
  }
  return found;
}

/**
 * Runs the sweep and returns a report; a test asserts `report.failures` is empty. Calls go
 * through `core.call`, so they meet the same validation, Authorizer and hooks as HTTP.
 */
export async function tenantIsolationSweep(options: IsolationOptions): Promise<IsolationReport> {
  const { core, pool } = options;
  const cases = options.cases ?? {};
  const services = core.services().filter((s) => options.include?.(s) ?? true);
  const hasPlatform = core.services().some((s) => s.name === 'platform.createApiClient');
  const useClient = options.apiClient ?? hasPlatform;
  const failures: IsolationFailure[] = [];

  const a = await options.organization('A');
  await options.seed(a);
  const b = await options.organization('B');
  const tables = await orgTables(pool);
  const world = await indexWorld(pool, tables, a);
  const needles = [...world.needles];
  const anyIds = needles.filter((n) => UUID.test(n));
  const snapshot = await checksums(pool, tables, a.organizationId);

  const actors: { label: 'owner' | 'apiClient'; actor: Actor }[] = [
    { label: 'owner', actor: b.actor },
  ];
  if (useClient) {
    const clientId = await makeClient(core, b, '*', null);
    actors.push({ label: 'apiClient', actor: { type: 'apiClient', clientId } });
  }

  const results: ServiceResult[] = [];
  const reached = new Set<string>();
  for (const service of services) {
    const c = cases[service.name];
    if (c?.exempt) continue;
    const input = c?.input
      ? c.input(world)
      : generateInput(service.input as never, picker(world, service, anyIds));
    const sent = collectStrings(input, new Set());
    for (const { label, actor } of actors) {
      const { outcome, body } = await run(core, service.name, input, actor, b.organizationId);
      results.push({ service: service.name, actor: label, input, outcome });
      // The owner holds every permission, so FORBIDDEN for the owner means the handler never ran
      // (a system-only service): like a validation failure, it needs a case.
      const early =
        outcome.kind === 'error' &&
        (outcome.code === 'VALIDATION_FAILED' ||
          (label === 'owner' && outcome.code === 'FORBIDDEN'));
      if (label === 'owner' && !early) reached.add(service.name);
      const after = await checksums(pool, tables, a.organizationId);
      const diff = changed(snapshot, after);
      if (diff.length) {
        failures.push({
          service: service.name,
          actor: label,
          oracle: 'unchanged',
          detail: `A's rows changed in ${diff.join(', ')}`,
        });
        for (const k of diff) snapshot.set(k, after.get(k) as string);
      }
      const text = json(body);
      const leaked = needles.filter((n) => !sent.has(n) && text.includes(n));
      if (leaked.length) {
        failures.push({
          service: service.name,
          actor: label,
          oracle: 'returned',
          detail: `response carries A's ids ${leaked.slice(0, 3).join(', ')}`,
        });
      }
      const clientIdInput =
        input && typeof input === 'object' ? (input as Record<string, unknown>).id : undefined;
      if (
        outcome.kind === 'ok' &&
        service.kind === 'mutation' &&
        typeof clientIdInput === 'string' &&
        world.needles.has(clientIdInput) &&
        !(await bHasId(pool, tables, b.organizationId, clientIdInput))
      ) {
        failures.push({
          service: service.name,
          actor: label,
          oracle: 'replayed',
          detail: `a create with A's id ${clientIdInput} succeeded without a row in B: A's entity was replayed`,
        });
      }
    }
  }

  for (const found of await links(pool, tables, b.organizationId, needles)) {
    failures.push({
      service: '*',
      actor: 'sweep',
      oracle: 'linked',
      detail: `B points at A: ${found}`,
    });
  }

  const exempt: Record<string, string> = {};
  for (const service of services) {
    const c = cases[service.name];
    if (c?.exempt) {
      exempt[service.name] = c.exempt;
      continue;
    }
    if (!reached.has(service.name)) {
      failures.push({
        service: service.name,
        actor: 'sweep',
        oracle: 'coverage',
        detail:
          "B's owner never reached the handler (VALIDATION_FAILED or FORBIDDEN): add an isolation case with `input` or `exempt`",
      });
    }
  }

  // Cross-scope: an API client of A holding the permission at one scope only.
  for (const service of services) {
    const make = cases[service.name]?.crossScope;
    if (!make) continue;
    if (!useClient) throw new Error('crossScope cases need platform (API clients)');
    const cs = await make(world);
    const clientId = await makeClient(core, a, cs.permission, cs.allowedScopeId);
    const { outcome, body } = await run(
      core,
      service.name,
      cs.input,
      { type: 'apiClient', clientId },
      a.organizationId,
    );
    if (service.kind === 'mutation') {
      if (!(
        outcome.kind === 'error' &&
        (outcome.code === 'FORBIDDEN' || outcome.code === 'NOT_FOUND')
      )) {
        failures.push({
          service: service.name,
          actor: 'scoped',
          oracle: 'crossScope',
          detail: `expected FORBIDDEN outside scope ${cs.allowedScopeId}, got ${json(outcome)}`,
        });
      }
    } else {
      const text = json(body);
      const shown = (cs.hiddenIds ?? []).filter((id) => text.includes(id));
      if (outcome.kind !== 'ok' && outcome.kind !== 'error') {
        failures.push({
          service: service.name,
          actor: 'scoped',
          oracle: 'crossScope',
          detail: json(outcome),
        });
      } else if (shown.length) {
        failures.push({
          service: service.name,
          actor: 'scoped',
          oracle: 'crossScope',
          detail: `answer shows ids outside the scope: ${shown.join(', ')}`,
        });
      }
    }
  }

  return {
    organizationA: a.organizationId,
    organizationB: b.organizationId,
    results,
    failures,
    exempt,
    crashes: results.filter((r) => r.outcome.kind === 'crash'),
    reached: [...reached].sort(),
  };
}

/** An API client of `org` holding one role (`permission` at `scopeId`, or org-wide). */
async function makeClient(
  core: Core,
  org: Organization,
  permission: string,
  scopeId: string | null,
): Promise<string> {
  const ctx = { actor: org.actor, organizationId: org.organizationId };
  const key = `isolation-${crypto.randomUUID().slice(0, 8)}`;
  const role = (await core.call(
    'platform.createRole',
    { key, name: key, permissions: [permission] },
    ctx,
  )) as { id: string };
  const made = (await core.call('platform.createApiClient', { name: key }, ctx)) as {
    client: { id: string };
  };
  await core.call(
    'platform.grant',
    { clientId: made.client.id, roleId: role.id, ...(scopeId ? { scopeId } : {}) },
    ctx,
  );
  return made.client.id;
}

/** Core's own tables that hold no organization's data, with the reason for each. */
export const coreGlobalTables: Readonly<Record<string, string>> = {
  'oc_core.migration': 'the applied migrations of every plugin, one set for the database',
};

/**
 * Tables of `oc_*` schemas without `organization_id` that are not on the `global` list.
 * Each global table needs a reason; start from `coreGlobalTables`.
 */
export async function organizationColumnCheck(
  pool: pg.Pool,
  global: Readonly<Record<string, string>>,
): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(`
    SELECT t.table_schema || '.' || t.table_name AS name
      FROM information_schema.tables t
     WHERE t.table_schema LIKE 'oc\\_%' AND t.table_type = 'BASE TABLE'
       AND NOT EXISTS (
         SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name
            AND c.column_name = 'organization_id')
     ORDER BY 1`);
  return rows.map((r) => r.name).filter((n) => !(n in global));
}
