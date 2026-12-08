// SPDX-License-Identifier: MIT
import type { ParsedExtensionFields, ServiceContext } from './plugin.js';

/** Refs of stored `pii` extension fields: `{ [plugin]: { [key]: ref } }`. */
export type ExtensionPiiRefs = Record<string, Record<string, string>>;

/**
 * Stores the `pii` extension fields of one entity in the PII store and returns the refs to keep
 * in the entity's `custom_fields_private` column. With `replaceAll` (an update that replaces the whole `customFields`),
 * fields that are not given are erased; otherwise the existing refs are kept.
 */
export async function storeExtensionPii(
  ctx: ServiceContext,
  args: {
    readonly subjectType: string;
    readonly subjectId: string;
    /** Prefix of the PII store's field name, for example `party.customFields`. */
    readonly fieldPrefix: string;
    readonly values: ParsedExtensionFields['pii'];
    readonly existing?: ExtensionPiiRefs;
    readonly replaceAll?: boolean;
  },
): Promise<ExtensionPiiRefs> {
  const existing = args.existing ?? {};
  const out: ExtensionPiiRefs = args.replaceAll ? {} : structuredClone(existing);
  for (const { plugin, key, value } of args.values) {
    const ref = existing[plugin]?.[key];
    if (ref) await ctx.pii.replace(ref, value);
    (out[plugin] ??= {})[key] =
      ref ??
      (await ctx.pii.put({
        subjectType: args.subjectType,
        subjectId: args.subjectId,
        field: `${args.fieldPrefix}.${plugin}.${key}`,
        value,
      }));
  }
  if (args.replaceAll) {
    const dropped = Object.entries(existing).flatMap(([plugin, refs]) =>
      Object.entries(refs).flatMap(([key, ref]) => (out[plugin]?.[key] ? [] : [ref])),
    );
    await ctx.pii.erase(dropped);
  }
  return out;
}

/** Reads stored `pii` extension fields back into an `customFields` object; erased values are left out. */
export async function readExtensionPii(
  ctx: ServiceContext,
  customFields: Record<string, Record<string, unknown>>,
  refs: ExtensionPiiRefs,
): Promise<Record<string, Record<string, unknown>>> {
  const all = Object.values(refs).flatMap((r) => Object.values(r));
  if (all.length === 0) return customFields;
  const values = await ctx.pii.get(all);
  const out = structuredClone(customFields);
  for (const [plugin, keys] of Object.entries(refs)) {
    for (const [key, ref] of Object.entries(keys)) {
      const v = values.get(ref);
      if (v && !v.erased) (out[plugin] ??= {})[key] = v.value;
    }
  }
  return out;
}
