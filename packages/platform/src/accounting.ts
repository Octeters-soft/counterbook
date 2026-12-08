// SPDX-License-Identifier: MIT
import { contribute } from '@counterbook/core';
import type { Contribution } from '@counterbook/core';
import { dimensionsPoint } from '@counterbook/accounting';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { ScopeType } from './model.js';
import { scope } from './schema.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An accounting dimension whose values are the active scopes of one `asDimension` scope type.
 * The plugin that declares the scope type contributes this next to it, so a
 * branch is modelled once and used both for permissions and on ledger lines.
 */
export function scopeDimension(type: ScopeType): Contribution {
  if (!type.asDimension) {
    throw new Error(`Scope type "${type.type}" is not marked asDimension`);
  }
  return contribute(dimensionsPoint, {
    key: type.type,
    label: type.label ?? type.type,
    async validate(ctx, values) {
      const ids = values.filter((v) => UUID.test(v));
      const found = ids.length
        ? await ctx.tx
            .select({ id: scope.id })
            .from(scope)
            .where(
              and(
                eq(scope.organizationId, ctx.organizationId),
                eq(scope.type, type.type),
                eq(scope.active, true),
                inArray(scope.id, ids),
              ),
            )
        : [];
      const known = new Set(found.map((r) => r.id));
      return values.filter((v) => !known.has(v));
    },
    async list(ctx, query) {
      const search = query.search?.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = await ctx.tx
        .select({ value: scope.id, code: scope.code, name: scope.name })
        .from(scope)
        .where(
          and(
            eq(scope.organizationId, ctx.organizationId),
            eq(scope.type, type.type),
            eq(scope.active, true),
            search
              ? sql`(${scope.code} || ' ' || ${scope.name}) ILIKE ${`%${search}%`}`
              : undefined,
          ),
        )
        .orderBy(scope.code)
        .limit(query.limit);
      return rows.map((r) => ({ value: r.value, label: `${r.code} ${r.name}` }));
    },
  });
}
