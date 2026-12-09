# Mount it in your app

`core.handler` is a fetch handler, `(request: Request) => Promise<Response>`. The config module
default-exports the core, so the CLI can load it:

```bash
pnpm exec counterbook migrate --config ./counterbook.config.js
```

A TypeScript config needs a loader: `node --import tsx node_modules/counterbook/dist/cli.js
migrate --config ./counterbook.config.ts`.

```ts
import { createCore, drizzleAdapter } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { platform, simpleIdentity } from 'counterbook/platform';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const identity = simpleIdentity({
  resolveUser: async (request) => {
    const userId = await myUserFromRequest(request);
    return userId ? { userId } : null;
  },
});

// The organization of an HTTP call is the x-counterbook-organization header.
const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: [platform({ identity }), ledger(), party(), accounting()],
  http: {
    basePath: '/api',
    resolveCallContext: (request) => identity.resolveCallContext(request),
  },
});

export default core;
```

`simpleIdentity` reads `x-counterbook-organization` itself. Other logins are in
[Access control](access-control.md). This page does not repeat that setup.

## 1. Hono

The core uses `basePath: '/api'`. Callers send `x-counterbook-organization`.

```ts no-check
app.all('/api/*', (c) => core.handler(c.req.raw));
```

## 2. Next.js App Router

`app/api/[...path]/route.ts`. The core uses `basePath: '/api'`. Callers send
`x-counterbook-organization`.

```ts no-check
const handler = (request: Request) => core.handler(request);
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
```

## 3. Node

The same shape as [`examples/host-app/src/server.ts`](../../examples/host-app/src/server.ts).
`hostPlugins()` allows every call while `hostPluginsWithPlatform` is the integrator path.
The core uses `basePath: '/api'`. The request headers, including
`x-counterbook-organization`, are copied onto the fetch `Request`.

```ts no-check
import { createServer } from 'node:http';

const server = createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const response = await core.handler(
      new Request(`http://localhost${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
        ...(body && req.method !== 'GET' ? { body } : {}),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  })();
});
```

A write can send `Idempotency-Key`. The same key and the same body replay the stored response.
What the key does, and how long it is kept, is in
[Retries, offline clients and personal data](idempotency-and-pii.md).

```bash
curl http://localhost:3000/api/accounting/accounts \
  -H 'x-counterbook-organization: org_1' \
  -H 'authorization: Bearer <your app session>' \
  -H 'Idempotency-Key: owner-investment-1'
```

Already on better-auth? Send `/api/auth/*` to better-auth and the rest of `/api` to
`core.handler`. The wiring is in [Access control](access-control.md).

## 4. After listen

Run cleanup on a schedule. The host app uses an hour
([`examples/host-app/src/server.ts`](../../examples/host-app/src/server.ts)). `hostPlugins()`
allows every call while `hostPluginsWithPlatform` is the integrator path.

```ts
const HOUR_MS = 60 * 60 * 1000;
const housekeeping = setInterval(() => {
  void core.idempotency.cleanup();
  void core.events.cleanup();
}, HOUR_MS);
housekeeping.unref();
```

Set `statement_timeout` and `idle_in_transaction_session_timeout` on the application role. A
long writing transaction anywhere on the Postgres server pauses async delivery until it ends.
Nothing is lost. `core.events.lag()` shows the blocker:

```ts
const lag = await core.events.lag();
```
