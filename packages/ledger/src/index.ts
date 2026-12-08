// SPDX-License-Identifier: MIT
import { contribute, defineListener, definePlugin, pluginRef } from '@counterbook/core';
import type { EventDefinition } from '@counterbook/core';
import {
  accountRulesPoint,
  booksPoint,
  clockPoint,
  holdCreated,
  holdVoided,
  ledgerEvents,
  postingGuardsPoint,
  transactionPosted,
} from './model.js';
import type { LedgerBook } from './model.js';
import * as schema from './schema.js';
import { services } from './services.js';
import type { LedgerServices } from './services.js';
import { ledgerEndpoints } from './endpoints.js';

export * from './model.js';
export { readBalances, readDimensionBalances } from './balances.js';
export type { BalanceQuery } from './balances.js';
export type { RollupResult } from './rollup.js';
export type { LedgerServices } from './services.js';

export const ledgerRef = pluginRef<'ledger', LedgerServices>('ledger');

export const ledgerMigrations = new URL('../migrations/', import.meta.url);

export const BUILT_IN_BOOKS = ['gl', 'stock', 'budget'] as const;
export type BuiltInBook = (typeof BUILT_IN_BOOKS)[number];

const descriptions: Record<BuiltInBook, string> = {
  gl: 'Money balances (general ledger)',
  stock: 'Stock quantities per item and location',
  budget: 'Budget amounts, commitments and consumption',
};

export interface LedgerOptions {
  readonly books?: Partial<Record<BuiltInBook, Omit<LedgerBook, 'id'>>>;
  readonly autoRollup?: boolean;
}

function rollupListener(id: string, event: EventDefinition) {
  return defineListener({
    id,
    event,
    mode: 'async',
    async handler(_event, ctx) {
      await ctx.plugin(ledgerRef).rollup({});
    },
  });
}

export function ledger(options: LedgerOptions = {}) {
  const books = BUILT_IN_BOOKS.map((id) =>
    contribute(booksPoint, { description: descriptions[id], ...options.books?.[id], id }),
  );
  const listeners =
    options.autoRollup === false
      ? []
      : [
          rollupListener('ledger.rollup.posted', transactionPosted),
          rollupListener('ledger.rollup.held', holdCreated),
          rollupListener('ledger.rollup.voided', holdVoided),
        ];
  return definePlugin({
    id: 'ledger',
    version: '0.0.0',
    schema,
    migrations: { folder: ledgerMigrations },
    services,
    events: ledgerEvents,
    listeners,
    extensions: {
      books: booksPoint,
      clock: clockPoint,
      accountRules: accountRulesPoint,
      postingGuards: postingGuardsPoint,
    },
    contributes: books,
    endpoints: ledgerEndpoints,
    permissions: [
      { id: 'ledger.post', description: 'Post and reverse ledger transactions' },
      { id: 'ledger.hold', description: 'Create, commit and void holds' },
      { id: 'ledger.read', description: 'Read transactions and balances' },
      { id: 'ledger.configure', description: 'Configure accounts and monitors' },
    ],
  });
}
