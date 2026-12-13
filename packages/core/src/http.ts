// SPDX-License-Identifier: MIT
import { describeError } from './describe-error.js';
import {
  Internal,
  isCounterbookError,
  MethodNotAllowed,
  NotFound,
  Unauthenticated,
  ValidationFailed,
} from './errors.js';
import { toWireJson } from './json.js';
import type { CallContext, EndpointDefinition, Logger } from './plugin.js';
import type { Registry } from './registry.js';

export interface BetterAuthLike {
  api: {
    getSession(args: { headers: Headers }): Promise<{
      user: { id: string };
      session: { id: string; activeOrganizationId?: string | null | undefined };
    } | null>;
  };
}

export interface HttpOptions {
  readonly basePath?: string;
  readonly resolveCallContext?: (request: Request) => Promise<CallContext | null>;
}

interface Route {
  readonly method: EndpointDefinition['method'];
  readonly segments: readonly string[];
  readonly service: string;
}

function split(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function match(route: Route, segments: readonly string[]): Record<string, string> | undefined {
  if (route.segments.length !== segments.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const r = route.segments[i] as string;
    const s = segments[i] as string;
    if (r.startsWith(':')) params[r.slice(1)] = decodeURIComponent(s);
    else if (r !== s) return undefined;
  }
  return params;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(toWireJson(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function createHttpHandler(args: {
  registry: Registry;
  call: (service: string, input: unknown, ctx: CallContext) => Promise<unknown>;
  auth: BetterAuthLike | undefined;
  options: HttpOptions | undefined;
  log: Logger;
}): (request: Request) => Promise<Response> {
  const basePath = split(args.options?.basePath ?? '');
  const routes: Route[] = args.registry.endpoints.map(({ pluginId, endpoint }) => ({
    method: endpoint.method,
    segments: split(endpoint.path),
    service: `${pluginId}.${endpoint.service}`,
  }));

  async function resolve(request: Request): Promise<CallContext | null> {
    if (args.options?.resolveCallContext) return args.options.resolveCallContext(request);
    if (!args.auth) return null;
    const session = await args.auth.api.getSession({ headers: request.headers });
    if (!session) return null;
    const organizationId = session.session.activeOrganizationId ?? undefined;
    return {
      actor: { type: 'user', userId: session.user.id, sessionId: session.session.id },
      ...(organizationId ? { organizationId } : {}),
    };
  }

  return async (request) => {
    try {
      const url = new URL(request.url);
      const segments = split(url.pathname);
      if (basePath.some((s, i) => segments[i] !== s)) throw new NotFound({});
      const rest = segments.slice(basePath.length);
      let found: { route: Route; params: Record<string, string> } | undefined;
      const allowed = new Set<string>();
      for (const route of routes) {
        const params = match(route, rest);
        if (!params) continue;
        if (route.method !== request.method) {
          allowed.add(route.method);
          continue;
        }
        found = { route, params };
        break;
      }
      // The path exists under other methods: 405, before authentication, like a 404.
      if (!found && allowed.size) {
        throw new MethodNotAllowed({ method: request.method, allowed: [...allowed].sort() });
      }
      if (!found) throw new NotFound({});

      const ctx = await resolve(request);
      if (!ctx) throw new Unauthenticated();

      let body: unknown = {};
      if (request.method === 'GET' || request.method === 'DELETE') {
        body = Object.fromEntries(url.searchParams);
      } else {
        const text = await request.text();
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            throw new ValidationFailed({
              issues: [{ path: [], message: 'Body is not valid JSON', code: 'invalid_json' }],
            });
          }
        }
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new ValidationFailed({
          issues: [{ path: [], message: 'Body must be a JSON object', code: 'invalid_type' }],
        });
      }
      const input = { ...(body as Record<string, unknown>), ...found.params };
      const key = request.headers.get('idempotency-key');
      const output = await args.call(found.route.service, input, {
        ...ctx,
        ...(key ? { idempotencyKey: key } : {}),
      });
      return json(200, output ?? null);
    } catch (err) {
      if (MethodNotAllowed.is(err)) {
        return json(err.status, err.toJSON(), { allow: err.params.allowed.join(', ') });
      }
      if (isCounterbookError(err)) return json(err.status, err.toJSON());
      args.log.error('unhandled error in HTTP handler', { error: describeError(err) });
      return json(500, new Internal({}).toJSON());
    }
  };
}
