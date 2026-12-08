// SPDX-License-Identifier: MIT
import { defineService } from '@counterbook/core';
import type { ClientApiOf, EndpointDefinition } from '@counterbook/core';
import { bigintAmount, decimal } from '@counterbook/core/money';
import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { createClient, defineClientPlugin } from '../src/index.js';
import type { CallOptions } from '../src/index.js';

// A plugin's client is typed from its service schemas and its endpoint list.
const services = {
  post: defineService({
    input: z.object({ amount: bigintAmount(), rate: decimal(), at: z.date().optional() }),
    output: z.object({
      id: z.string(),
      amount: z.bigint(),
      lines: z.array(z.object({ rate: decimal(), at: z.date() })),
      note: z.string().nullable(),
    }),
    permission: 'demo.write',
    kind: 'mutation',
    handler: () => Promise.reject(new Error('types only')),
  }),
  list: defineService({
    input: z.object({ status: z.enum(['open', 'closed']).optional() }),
    output: z.array(z.object({ id: z.string() })),
    permission: 'demo.read',
    kind: 'query',
    handler: () => Promise.reject(new Error('types only')),
  }),
  ping: defineService({
    input: z.object({}),
    output: z.object({ at: z.date() }),
    permission: 'demo.read',
    kind: 'query',
    handler: () => Promise.reject(new Error('types only')),
  }),
  internalOnly: defineService({
    input: z.object({}),
    output: z.null(),
    permission: 'demo.read',
    kind: 'query',
    handler: () => Promise.reject(new Error('types only')),
  }),
};

const endpoints = [
  { method: 'POST', path: '/demo/post', service: 'post' },
  { method: 'POST', path: '/demo/list', service: 'list' },
  { method: 'GET', path: '/demo/ping', service: 'ping' },
] as const satisfies readonly EndpointDefinition[];

const demoClient = () =>
  defineClientPlugin<'demo', ClientApiOf<typeof services, typeof endpoints>>('demo', endpoints);

const api = createClient({
  baseURL: '/api',
  plugins: [demoClient()],
  fetch: () => Promise.resolve(Response.json(null)),
});

describe('client types', () => {
  it('has one namespace per plugin id and one method per service with an endpoint', () => {
    expectTypeOf(services).toHaveProperty('internalOnly');
    expectTypeOf(api).toHaveProperty('demo');
    expectTypeOf(api.demo).toHaveProperty('post');
    expectTypeOf(api.demo).toHaveProperty('list');
    expectTypeOf(api.demo).not.toHaveProperty('internalOnly');
  });

  it('takes the wire input: bigint or string amounts, decimals as strings', () => {
    type Input = Parameters<typeof api.demo.post>[0];
    expectTypeOf<Input['amount']>().toEqualTypeOf<bigint | string>();
    expectTypeOf<Input['rate']>().toEqualTypeOf<string>();
    expectTypeOf<Parameters<typeof api.demo.post>[1]>().toEqualTypeOf<CallOptions | undefined>();
  });

  it('returns the wire output: bigint, decimals and dates as strings, deeply', () => {
    type Output = Awaited<ReturnType<typeof api.demo.post>>;
    expectTypeOf<Output['amount']>().toEqualTypeOf<string>();
    expectTypeOf<Output['lines'][number]>().toEqualTypeOf<{ rate: string; at: string }>();
    expectTypeOf<Output['note']>().toEqualTypeOf<string | null>();
  });

  it('lets the input be left out when every field is optional', () => {
    expectTypeOf(api.demo.list).toBeCallableWith();
    expectTypeOf(api.demo.list).toBeCallableWith({ status: 'open' });
    expectTypeOf(api.demo.ping).toBeCallableWith();
    // @ts-expect-error -- `amount` and `rate` are required
    const missing = () => api.demo.post();
    expectTypeOf(missing).toBeFunction();
  });
});
