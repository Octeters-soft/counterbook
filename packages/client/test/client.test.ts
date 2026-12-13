// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { ApiError, createClient, defineClientPlugin, isApiError } from '../src/index.js';
import type { ContractMap, FetchLike } from '../src/index.js';

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly credentials: string | undefined;
}

function fakeFetch(answer: (sent: Sent) => Response = () => Response.json({ ok: true })) {
  const sent: Sent[] = [];
  const fetch: FetchLike = (url, init) => {
    const one: Sent = {
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined,
      credentials: init.credentials,
    };
    sent.push(one);
    if (init.signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
    return Promise.resolve(answer(one));
  };
  return { fetch, sent };
}

const shop = defineClientPlugin<'shop', ContractMap>('shop', [
  { method: 'POST', path: '/shop/orders', service: 'createOrder' },
  { method: 'GET', path: '/shop/orders/:orderId', service: 'getOrder' },
  { method: 'GET', path: '/shop/orders', service: 'listOrders' },
  { method: 'POST', path: '/shop/orders/list', service: 'listOrders' },
  { method: 'GET', path: '/shop/search', service: 'search' },
  { method: 'DELETE', path: '/shop/orders/:orderId', service: 'cancelOrder' },
]);

type Loose = Record<string, (input?: unknown, options?: unknown) => Promise<unknown>>;

function looseClient(fetch: FetchLike, baseURL = 'https://erp.test/api') {
  const client = createClient({ baseURL, plugins: [shop], fetch });
  return client.shop as unknown as Loose;
}

describe('createClient', () => {
  it('sends a POST with a JSON body and turns bigint into strings', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    const out = await api.createOrder!({ amount: 12345678901234567890n, when: new Date(0) });
    expect(out).toEqual({ ok: true });
    expect(sent[0]!.url).toBe('https://erp.test/api/shop/orders');
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(sent[0]!.body!)).toEqual({
      amount: '12345678901234567890',
      when: '1970-01-01T00:00:00.000Z',
    });
  });

  it('fills and encodes path parameters, and leaves them out of the query', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await api.getOrder!({ orderId: 'a/b c', expand: true });
    expect(sent[0]!.url).toBe('https://erp.test/api/shop/orders/a%2Fb%20c?expand=true');
    expect(sent[0]!.body).toBeUndefined();
    expect(sent[0]!.headers.has('content-type')).toBe(false);
  });

  it('sends GET and DELETE inputs as a flat query string', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await api.search!({ q: 'x&y', limit: 5, from: 10n, skip: undefined });
    expect(sent[0]!.url).toBe('https://erp.test/api/shop/search?q=x%26y&limit=5&from=10');
    await api.cancelOrder!({ orderId: 'o1' });
    expect(sent[1]!.method).toBe('DELETE');
    expect(sent[1]!.url).toBe('https://erp.test/api/shop/orders/o1');
  });

  it('refuses an object or an array in a query string before sending', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await expect(api.search!({ filter: { a: 1 } })).rejects.toMatchObject({
      code: 'CLIENT_INPUT_INVALID',
      params: { field: 'filter' },
    });
    await expect(api.search!({ ids: ['a'] })).rejects.toMatchObject({
      code: 'CLIENT_INPUT_INVALID',
    });
    expect(sent).toHaveLength(0);
  });

  it('refuses a missing path parameter before sending', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await expect(api.getOrder!({})).rejects.toMatchObject({
      code: 'CLIENT_INPUT_INVALID',
      params: { field: 'orderId' },
    });
    await expect(api.createOrder!('nope')).rejects.toMatchObject({ code: 'CLIENT_INPUT_INVALID' });
    expect(sent).toHaveLength(0);
  });

  it('uses the JSON-body endpoint when a service has two', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await api.listOrders!({ open: true });
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.url).toBe('https://erp.test/api/shop/orders/list');
    expect(JSON.parse(sent[0]!.body!)).toEqual({ open: true });
  });

  it('sends an empty object when the input is left out', async () => {
    const { fetch, sent } = fakeFetch();
    const api = looseClient(fetch);
    await api.createOrder!();
    expect(sent[0]!.body).toBe('{}');
  });

  it('joins the base URL with or without a trailing slash, and accepts a path', async () => {
    for (const base of ['https://erp.test/api', 'https://erp.test/api/', '/api', '/api/']) {
      const { fetch, sent } = fakeFetch();
      await looseClient(fetch, base).createOrder!({});
      expect(sent[0]!.url).toBe(`${base.replace(/\/$/, '')}/shop/orders`);
    }
  });

  it('merges headers: defaults, the client, then the call, then the idempotency key', async () => {
    const { fetch, sent } = fakeFetch();
    let token = 0;
    const client = createClient({
      baseURL: 'https://erp.test',
      plugins: [shop],
      fetch,
      headers: () => Promise.resolve({ authorization: `Bearer t${++token}`, 'x-a': 'client' }),
      credentials: 'include',
    });
    const api = client.shop as unknown as Loose;
    await api.createOrder!({}, { headers: [['x-a', 'call']], idempotencyKey: 'k-1' });
    await api.createOrder!({});
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer t1');
    expect(sent[0]!.headers.get('x-a')).toBe('call');
    expect(sent[0]!.headers.get('idempotency-key')).toBe('k-1');
    expect(sent[0]!.headers.get('accept')).toBe('application/json');
    expect(sent[0]!.credentials).toBe('include');
    expect(sent[1]!.headers.get('authorization')).toBe('Bearer t2');
    expect(sent[1]!.headers.has('idempotency-key')).toBe(false);
  });

  it('returns null for an empty or null body', async () => {
    const { fetch } = fakeFetch(() => new Response('null'));
    expect(await looseClient(fetch).createOrder!({})).toBeNull();
    const empty = fakeFetch(() => new Response(''));
    expect(await looseClient(empty.fetch).createOrder!({})).toBeNull();
  });

  it('throws ApiError with the server code, status and params', async () => {
    const { fetch } = fakeFetch(() =>
      Response.json(
        {
          code: 'PERIOD_CLOSED',
          message: 'The accounting period for 2026-01-01 is closed.',
          i18nKey: 'errors.PERIOD_CLOSED',
          params: { date: '2026-01-01' },
        },
        { status: 422 },
      ),
    );
    const err: unknown = await looseClient(fetch).createOrder!({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(isApiError(err, 'PERIOD_CLOSED')).toBe(true);
    expect(isApiError(err, 'FORBIDDEN')).toBe(false);
    expect(err).toMatchObject({
      status: 422,
      code: 'PERIOD_CLOSED',
      message: 'The accounting period for 2026-01-01 is closed.',
      i18nKey: 'errors.PERIOD_CLOSED',
      params: { date: '2026-01-01' },
    });
  });

  it('gives errors the client raises itself a translation key too', async () => {
    const html = fakeFetch(() => new Response('<html>', { status: 200 }));
    const err: unknown = await looseClient(html.fetch).createOrder!({}).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'CLIENT_RESPONSE_INVALID',
      i18nKey: 'errors.CLIENT_RESPONSE_INVALID',
      message: 'The response body is not JSON',
    });
  });

  it('throws CLIENT_RESPONSE_INVALID for a non-JSON body or another shape', async () => {
    const html = fakeFetch(() => new Response('<html>', { status: 502 }));
    await expect(looseClient(html.fetch).createOrder!({})).rejects.toMatchObject({
      status: 502,
      code: 'CLIENT_RESPONSE_INVALID',
    });
    const okHtml = fakeFetch(() => new Response('<html>', { status: 200 }));
    await expect(looseClient(okHtml.fetch).createOrder!({})).rejects.toMatchObject({
      status: 200,
      code: 'CLIENT_RESPONSE_INVALID',
    });
    const other = fakeFetch(() => Response.json({ error: 'x' }, { status: 500 }));
    await expect(looseClient(other.fetch).createOrder!({})).rejects.toMatchObject({
      status: 500,
      code: 'CLIENT_RESPONSE_INVALID',
    });
  });

  it('passes the signal on and does not wrap a network failure', async () => {
    const { fetch, sent } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const err: unknown = await looseClient(fetch).createOrder!(
      {},
      { signal: controller.signal },
    ).catch((e: unknown) => e);
    expect(sent[0]!.signal).toBe(controller.signal);
    expect(err).toBeInstanceOf(DOMException);
    expect(isApiError(err)).toBe(false);
  });

  it('refuses two plugins with the same id', () => {
    expect(() =>
      createClient({ baseURL: '/api', plugins: [shop, shop], fetch: fakeFetch().fetch }),
    ).toThrow(/Two client plugins have the id "shop"/);
  });

  it('exposes one method per service, frozen', () => {
    const client = createClient({ baseURL: '/api', plugins: [shop], fetch: fakeFetch().fetch });
    expect(Object.keys(client.shop).sort()).toEqual([
      'cancelOrder',
      'createOrder',
      'getOrder',
      'listOrders',
      'search',
    ]);
    expect(Object.isFrozen(client)).toBe(true);
    expect(Object.isFrozen(client.shop)).toBe(true);
  });
});
