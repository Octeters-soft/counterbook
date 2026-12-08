// SPDX-License-Identifier: MIT
import type { z } from 'zod';

/* Builds a small valid input for a service from its Zod 4 schema. Ids are
 * filled from organization A's data so that every call aims at A. */

type Schema = z.ZodType;
interface Def {
  readonly type: string;
  readonly [key: string]: unknown;
}

function defOf(schema: Schema): Def {
  return (schema as unknown as { _zod: { def: Def } })._zod.def;
}

/** Chooses A's ids for a field; `uuid` says whether the field must be a UUID. */
export type IdPicker = (field: string, uuid: boolean) => string | undefined;

const STRING_CANDIDATES = [
  'x',
  'X1',
  'a1',
  '1',
  '1.00',
  'USD',
  'USD/2',
  'UTC',
  'US',
  '2026-01-15',
  'x@example.com',
  'x-1',
  'abc',
  'ABC1',
  '2026-01-15T00:00:00.000Z',
  'https://example.com',
  'xxxxxxxx',
];
const NUMBER_CANDIDATES = [1, 0, 2, 10, 100, 0.5, -1];
const NO_VALUE = Symbol('none');

function idLike(name: string): boolean {
  return /(^id$|Id$|Ids$)/.test(name);
}

function isUuid(schema: Schema): boolean {
  const def = defOf(schema);
  return def.type === 'string' && def.format === 'uuid';
}

/** The innermost schema behind optional, nullable, default, pipe and lazy wrappers. */
function core(schema: Schema): Schema {
  let s = schema;
  for (let i = 0; i < 20; i++) {
    const def = defOf(s);
    if (
      def.type === 'optional' ||
      def.type === 'nullable' ||
      def.type === 'default' ||
      def.type === 'prefault' ||
      def.type === 'readonly' ||
      def.type === 'catch' ||
      def.type === 'nonoptional'
    ) {
      s = def.innerType as Schema;
    } else if (def.type === 'pipe') {
      s = def.in as Schema;
    } else if (def.type === 'lazy') {
      s = (def.getter as () => Schema)();
    } else return s;
  }
  return s;
}

function valid(schema: Schema, value: unknown): boolean {
  // A transform or refinement may throw on a bad candidate instead of reporting an issue.
  try {
    return schema.safeParse(value).success;
  } catch {
    return false;
  }
}

interface Context {
  readonly pick: IdPicker;
  readonly depth: number;
  /** Fill every optional field too, not only the required ones and optional ids. */
  readonly allFields: boolean;
}

export interface GenerateOptions {
  /**
   * Fill every optional field as well (the `GET` sweep, so each one crosses a
   * query string). By default only required fields and optional ids are filled.
   */
  readonly allFields?: boolean;
}

function value(schema: Schema, field: string, ctx: Context): unknown {
  if (ctx.depth > 8) return NO_VALUE;
  const inner = core(schema);
  const def = defOf(inner);
  const next = { ...ctx, depth: ctx.depth + 1 };
  switch (def.type) {
    case 'string': {
      if (idLike(field) || def.format === 'uuid') {
        const id = ctx.pick(field, def.format === 'uuid');
        if (id !== undefined && valid(inner, id)) return id;
        if (def.format === 'uuid') return '00000000-0000-4000-8000-000000000000';
      }
      for (const c of STRING_CANDIDATES) if (valid(inner, c)) return c;
      for (const n of [16, 32, 64]) if (valid(inner, 'x'.repeat(n))) return 'x'.repeat(n);
      return 'x';
    }
    case 'number':
      for (const c of NUMBER_CANDIDATES) if (valid(inner, c)) return c;
      return 1;
    case 'bigint':
      return 1n;
    case 'boolean':
      return false;
    case 'date':
      return new Date('2026-01-15T00:00:00.000Z');
    case 'literal':
      return (def.values as unknown[])[0];
    case 'enum':
      return Object.values(def.entries as Record<string, unknown>)[0];
    case 'null':
      return null;
    case 'undefined':
    case 'void':
      return undefined;
    case 'any':
    case 'unknown':
      return {};
    case 'record':
      return {};
    case 'array': {
      const element = def.element as Schema;
      const item = value(element, field.replace(/Ids$/, 'Id'), next);
      if (item === NO_VALUE) return [];
      if (idLike(field) || isUuid(core(element))) return [item];
      if (valid(inner, [])) return [];
      // As many items as the array's minimum length asks for.
      for (let n = 1; n <= 4; n++) {
        const items = Array.from({ length: n }, () => item);
        if (valid(inner, items)) return items;
      }
      return [item, item];
    }
    case 'tuple':
      return (def.items as Schema[]).map((s, i) => value(s, `${field}${String(i)}`, next));
    case 'union': {
      for (const option of def.options as Schema[]) {
        const v = value(option, field, next);
        if (v !== NO_VALUE && valid(inner, v)) return v;
      }
      const first = (def.options as Schema[])[0];
      return first ? value(first, field, next) : NO_VALUE;
    }
    case 'intersection': {
      const left = value(def.left as Schema, field, next);
      const right = value(def.right as Schema, field, next);
      return typeof left === 'object' && typeof right === 'object'
        ? { ...(left as object), ...(right as object) }
        : left;
    }
    case 'object':
      return object(inner, next, 'ids');
    default:
      return NO_VALUE;
  }
}

/**
 * An object's value: required fields always; optional id fields per `optionalIds`
 * (`ids` = all of them, `none`, or one named field).
 */
function object(schema: Schema, ctx: Context, optionalIds: string): Record<string, unknown> {
  const shape = defOf(schema).shape as Record<string, Schema>;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    const t = defOf(field).type;
    const optional = t === 'optional' || t === 'default' || t === 'prefault';
    if (optional && !ctx.allFields) {
      const wanted =
        idLike(key) && (optionalIds === 'ids' || optionalIds === key) && t === 'optional';
      if (!wanted) continue;
    }
    const v = value(field, key, ctx);
    if (v !== NO_VALUE && v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * A valid input for `schema` aimed at organization A, or the best attempt when none of the
 * variants validates (the call then fails with `VALIDATION_FAILED`).
 */
export function generateInput(
  schema: Schema,
  pick: IdPicker,
  options: GenerateOptions = {},
): unknown {
  const ctx: Context = { pick, depth: 0, allFields: options.allFields ?? false };
  const top = core(schema);
  if (defOf(top).type !== 'object') {
    const v = value(schema, 'input', ctx);
    return v === NO_VALUE ? {} : v;
  }
  const shape = defOf(top).shape as Record<string, Schema>;
  const optionalIds = Object.entries(shape)
    .filter(([k, f]) => idLike(k) && defOf(f).type === 'optional')
    .map(([k]) => k);
  // All optional ids first (aim at as much of A as possible), then none, then one at a time:
  // a refinement such as "exactly one of userId and clientId" passes on one of these.
  const variants = ['ids', 'none', ...optionalIds];
  let first: unknown;
  for (const v of variants) {
    const input = object(top, ctx, v);
    first ??= input;
    if (valid(schema, input)) return input;
  }
  return first;
}
