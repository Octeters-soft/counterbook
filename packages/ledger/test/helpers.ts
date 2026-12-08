// SPDX-License-Identifier: MIT
import { contribute, defineError, definePlugin } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import {
  allowAllAuthorizer,
  createTestCore,
  systemActor,
  testCallContext,
} from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { z } from 'zod';
import {
  accountRulesPoint,
  booksPoint,
  clockPoint,
  ledger,
  postingGuardsPoint,
} from '../src/index.js';
import type { Proposal } from '../src/index.js';

export const Vetoed = defineError<{ reference: string }>('TEST_VETOED', { status: 422 });

export const guardCalls: Proposal[] = [];

/** The date the test clock reports; null falls back to the ledger's UTC default. */
export const clock: { today: string | null } = { today: null };

export function testPlugins(options: { autoRollup?: boolean } = {}) {
  return [
    ledger({
      autoRollup: options.autoRollup ?? false,
      books: { gl: { rollupDimensions: ['project'] } },
    }),
    definePlugin({
      id: 'ledger-test',
      version: '0.0.0',
      dependsOn: { ledger: '*' },
      contributes: [
        contribute(postingGuardsPoint, {
          id: 'veto',
          check: (_ctx, proposal) => {
            guardCalls.push(proposal);
            if (proposal.reference.startsWith('veto')) {
              return Promise.reject(new Vetoed({ reference: proposal.reference }));
            }
            return Promise.resolve();
          },
        }),
        contribute(accountRulesPoint, {
          book: 'stock',
          pattern: 'stock:location:*:item:*',
          bounds: { min: 0n },
        }),
        contribute(accountRulesPoint, {
          book: 'budget',
          pattern: 'budget:line:*',
          bounds: { min: 0n },
        }),
        contribute(clockPoint, {
          id: 'test-clock',
          today: () => Promise.resolve(clock.today ?? new Date().toISOString().slice(0, 10)),
        }),
        contribute(booksPoint, { id: 'chained', hashChain: true }),
        contribute(booksPoint, {
          id: 'typed',
          metadata: { transaction: z.object({ source: z.string() }).strict() },
        }),
      ],
    }),
    allowAllAuthorizer(),
  ] as const;
}

export type Plugins = ReturnType<typeof testPlugins>;

export async function setup(options: { autoRollup?: boolean; poolSize?: number } = {}) {
  return createTestCore({
    plugins: testPlugins(options),
    poolSize: options.poolSize ?? 30,
    events: { backoffBaseMs: 60_000 },
  });
}

export function orgContext(): CallContext {
  return testCallContext();
}

export function systemContext(organizationId: string): CallContext {
  return { actor: systemActor('test'), organizationId };
}

export async function rollupAll(t: TestCore<Plugins>, ctx: CallContext, timeoutMs = 10_000) {
  const sys = systemContext(ctx.organizationId ?? '');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await t.core.api.ledger.rollup({}, sys);
    const lag = await t.core.api.ledger.lag({}, sys);
    if (lag.postings === 0 && lag.holdLines === 0) return;
    if (Date.now() > deadline) throw new Error(`Rollup did not catch up: ${JSON.stringify(lag)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

let counter = 0;
export function ref(prefix = 'ref'): string {
  counter++;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export function transfer(from: string, to: string, amount: bigint, asset = 'USD/2') {
  return [
    { account: from, asset, amount: -amount },
    { account: to, asset, amount },
  ];
}
