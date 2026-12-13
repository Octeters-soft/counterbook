// SPDX-License-Identifier: MIT
/*
 * @counterbook/client: a typed client for counterbook's HTTP endpoints. It has no
 * runtime dependencies and no Node built-ins, so it runs wherever `fetch` does.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One HTTP endpoint of a plugin: the same shape as core's `EndpointDefinition`. */
export interface ClientEndpoint {
  readonly method: HttpMethod;
  readonly path: string;
  readonly service: string;
}

/** The wire input and output of one service (core's `WireContract`). */
export interface Contract {
  readonly input: unknown;
  readonly output: unknown;
}

export type ContractMap = Record<string, Contract>;

declare const contractBrand: unique symbol;

/** A plugin as the client knows it: its id and its endpoints. The contract is a type only. */
export interface ClientPlugin<Id extends string = string, C extends ContractMap = ContractMap> {
  readonly kind: 'clientPlugin';
  readonly id: Id;
  readonly endpoints: readonly ClientEndpoint[];
  readonly [contractBrand]?: C;
}

/**
 * Declares a plugin's client. `C` is normally `ClientApiOf<Services, typeof endpoints>` from
 * `@counterbook/core`, imported as a type, so no server code reaches the bundle.
 */
export function defineClientPlugin<Id extends string, C extends ContractMap>(
  id: Id,
  endpoints: readonly ClientEndpoint[],
): ClientPlugin<Id, C> {
  return { kind: 'clientPlugin', id, endpoints };
}

export type HeadersLike =
  Headers | Readonly<Record<string, string>> | readonly (readonly [string, string])[];

export interface CallOptions {
  /** Sent as the `Idempotency-Key` header. Reuse it when you send the same write again. */
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly headers?: HeadersLike;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions<P extends readonly ClientPlugin[]> {
  /** An absolute URL, or a path such as `/api` for a page served from the same origin. */
  readonly baseURL: string;
  readonly plugins: P;
  /** Defaults to `globalThis.fetch`. Pass your own to add retries, logging or a test handler. */
  readonly fetch?: FetchLike;
  /** Sent with every call; a function is called for every call, for tokens that refresh. */
  readonly headers?: HeadersLike | (() => HeadersLike | Promise<HeadersLike>);
  readonly credentials?: 'omit' | 'same-origin' | 'include';
}

// `{}` is meant here: an input is optional when the empty object satisfies it.
// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type
type IsOptional<T> = Record<never, never> extends T ? true : false;

/** A service as a method: the input may be left out when every field is optional. */
export type ClientMethod<C extends Contract> =
  IsOptional<C['input']> extends true
    ? (input?: C['input'], options?: CallOptions) => Promise<C['output']>
    : (input: C['input'], options?: CallOptions) => Promise<C['output']>;

export type ClientApi<C extends ContractMap> = { readonly [K in keyof C]: ClientMethod<C[K]> };

type ContractOf<P> = P extends ClientPlugin<string, infer C> ? C : never;

/** The client's shape: one namespace per plugin id. */
export type Client<P extends readonly ClientPlugin[]> = {
  readonly [K in P[number] as K['id']]: ClientApi<ContractOf<K>>;
};

/** An error answer from the server, or a client-side problem with the call or the answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly params: Record<string, unknown>;
  /** The translation key, `errors.<code>`, for apps that show their own text. */
  readonly i18nKey: string;

  constructor(args: {
    status: number;
    code: string;
    message: string;
    i18nKey?: string;
    params?: Record<string, unknown>;
  }) {
    super(args.message);
    this.name = 'ApiError';
    this.status = args.status;
    this.code = args.code;
    this.i18nKey = args.i18nKey ?? `errors.${args.code}`;
    this.params = args.params ?? {};
  }
}

/** True when `err` is an `ApiError`, and, when `code` is given, has that code. */
export function isApiError(err: unknown, code?: string): err is ApiError {
  return err instanceof ApiError && (code === undefined || err.code === code);
}

function inputError(message: string, params: Record<string, unknown>): ApiError {
  return new ApiError({ status: 0, code: 'CLIENT_INPUT_INVALID', message, params });
}

const QUERY_METHODS: ReadonlySet<HttpMethod> = new Set(['GET', 'DELETE']);

/** One endpoint per service; the one with a JSON body wins when there are several. */
function pickEndpoints(endpoints: readonly ClientEndpoint[]): Map<string, ClientEndpoint> {
  const chosen = new Map<string, ClientEndpoint>();
  for (const endpoint of endpoints) {
    const current = chosen.get(endpoint.service);
    if (!current || (QUERY_METHODS.has(current.method) && !QUERY_METHODS.has(endpoint.method))) {
      chosen.set(endpoint.service, endpoint);
    }
  }
  return chosen;
}

function wireJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

function queryValue(key: string, value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  throw inputError(`Input field "${key}" cannot be sent in a query string`, { field: key });
}

function joinUrl(baseURL: string, path: string): string {
  return `${baseURL.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

function buildRequest(
  endpoint: ClientEndpoint,
  input: unknown,
): { path: string; query: URLSearchParams | undefined; body: string | undefined } {
  if (
    input !== undefined &&
    (typeof input !== 'object' || input === null || Array.isArray(input))
  ) {
    throw inputError('Input must be an object', { service: endpoint.service });
  }
  const fields = (input ?? {}) as Record<string, unknown>;
  const used = new Set<string>();
  const path = endpoint.path
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment;
      const name = segment.slice(1);
      const value = fields[name];
      if (value === undefined || value === null || value === '') {
        throw inputError(`Path parameter "${name}" is missing`, { field: name });
      }
      used.add(name);
      return encodeURIComponent(queryValue(name, value));
    })
    .join('/');
  const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => !used.has(key)));

  if (QUERY_METHODS.has(endpoint.method)) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) query.append(key, queryValue(key, value));
    }
    return { path, query, body: undefined };
  }
  return { path, query: undefined, body: wireJson(rest) };
}

function isErrorBody(value: unknown): value is {
  code: string;
  message: string;
  i18nKey?: string;
  params?: Record<string, unknown>;
} {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.code === 'string' &&
    typeof v.message === 'string' &&
    (v.i18nKey === undefined || typeof v.i18nKey === 'string') &&
    (v.params === undefined || (typeof v.params === 'object' && v.params !== null))
  );
}

function mergeHeaders(target: Headers, source: HeadersLike | undefined): void {
  if (!source) return;
  if (source instanceof Headers) {
    source.forEach((value, key) => {
      target.set(key, value);
    });
    return;
  }
  const entries = Array.isArray(source)
    ? (source as readonly (readonly [string, string])[])
    : Object.entries(source as Readonly<Record<string, string>>);
  for (const [key, value] of entries) target.set(key, value);
}

/**
 * Creates a client for the given plugins:
 * `createClient({ baseURL, plugins: [ledgerClient()] }).ledger.post(input)`.
 */
export function createClient<const P extends readonly ClientPlugin[]>(
  options: ClientOptions<P>,
): Client<P> {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const client: Record<string, Record<string, unknown>> = {};

  async function call(
    endpoint: ClientEndpoint,
    input: unknown,
    callOptions: CallOptions | undefined,
  ): Promise<unknown> {
    const { path, query, body } = buildRequest(endpoint, input);
    const search = query?.toString();
    const url = joinUrl(options.baseURL, path) + (search ? `?${search}` : '');

    const headers = new Headers({ accept: 'application/json' });
    if (body !== undefined) headers.set('content-type', 'application/json');
    mergeHeaders(
      headers,
      typeof options.headers === 'function' ? await options.headers() : options.headers,
    );
    mergeHeaders(headers, callOptions?.headers);
    if (callOptions?.idempotencyKey) headers.set('idempotency-key', callOptions.idempotencyKey);

    const response = await doFetch(url, {
      method: endpoint.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
    });

    const text = await response.text();
    let parsed: unknown;
    let parseable = true;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      parseable = false;
    }

    if (response.ok) {
      if (!parseable) {
        throw new ApiError({
          status: response.status,
          code: 'CLIENT_RESPONSE_INVALID',
          message: 'The response body is not JSON',
        });
      }
      return parsed;
    }
    if (parseable && isErrorBody(parsed)) {
      throw new ApiError({
        status: response.status,
        code: parsed.code,
        message: parsed.message,
        ...(parsed.i18nKey ? { i18nKey: parsed.i18nKey } : {}),
        ...(parsed.params ? { params: parsed.params } : {}),
      });
    }
    throw new ApiError({
      status: response.status,
      code: 'CLIENT_RESPONSE_INVALID',
      message: `The server answered ${response.status} without an error body`,
    });
  }

  for (const plugin of options.plugins) {
    if (Object.hasOwn(client, plugin.id)) {
      throw new Error(`Two client plugins have the id "${plugin.id}"`);
    }
    const methods: Record<string, unknown> = {};
    for (const [service, endpoint] of pickEndpoints(plugin.endpoints)) {
      methods[service] = (input?: unknown, callOptions?: CallOptions) =>
        call(endpoint, input, callOptions);
    }
    client[plugin.id] = Object.freeze(methods);
  }
  return Object.freeze(client) as Client<P>;
}
