// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import type { postedEntry, settings } from './schema.js';

export type SettingsRow = typeof settings.$inferSelect;
export type PostedEntryRow = typeof postedEntry.$inferSelect;

export interface TxCache {
  settings?: SettingsRow | null;
  dataDimensions?: Set<string> | undefined;
  readonly validValues: Map<string, Set<string>>;
  readonly entries: Map<string, PostedEntryRow>;
}

const caches = new WeakMap<object, TxCache>();

export function txCache(ctx: Pick<ServiceContext, 'tx'>): TxCache {
  let cache = caches.get(ctx.tx);
  if (!cache) {
    cache = { validValues: new Map(), entries: new Map() };
    caches.set(ctx.tx, cache);
  }
  return cache;
}

export function resetTxCache(ctx: Pick<ServiceContext, 'tx'>): void {
  caches.delete(ctx.tx);
}
