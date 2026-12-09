# Counter Book

The runtime every Counter Book plugin builds on: `createCore()`, the plugin contract, the service call
pipeline, transactions, idempotency, the event outbox and dispatcher, hooks, extension points and
fields, typed errors, money/decimal primitives, the migration runner and CLI, and a fetch-API HTTP
handler.

## Quick start

```ts
import { createCore, drizzleAdapter } from 'counterbook';
import type { BetterAuthLike } from 'counterbook';
import { ledger } from 'counterbook/ledger';
import { platform } from 'counterbook/platform';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

declare const auth: BetterAuthLike;

const core = createCore({
  database: drizzleAdapter(
    drizzle({ client: new pg.Pool({ connectionString: process.env.DATABASE_URL }) }),
  ),
  plugins: [platform({ identity }), ledger()],
  auth, // a better-auth instance (used by the HTTP handler and the migration pre-check)
  http: { basePath: '/api/core' },
});

await core.migrate(); // or: counterbook migrate --config ./counterbook.config.ts
await core.start(); // async event dispatcher
```

`createCore` throws `CORE_CONFIG_INVALID` listing every problem (duplicate ids, missing or
incompatible dependencies, cycles, unknown hook/listener/contribution targets, naming rules) and
fails if no plugin contributes an `Authorizer` (secure by default; use `allowAllAuthorizer()`
from `counterbook/test-utils` in tests).

## Writing a plugin

```ts
import { definePlugin, defineService, defineEvent, pluginRef } from 'counterbook';
import { z } from 'zod';

export const noteCreated = defineEvent({
  type: 'notes.note.created',
  version: 1,
  schema: z.object({ id: z.string() }),
});

const services = {
  create: defineService({
    input: z.object({ title: z.string() }),
    output: z.object({ id: z.string(), title: z.string() }),
    permission: 'notes.note.create',
    kind: 'mutation',
    async handler(input, ctx) {
      // ctx.tx is the only database handle; insert the row here. The call commits or rolls back together.
      const id = crypto.randomUUID();
      await ctx.emit(noteCreated, { id }); // always await emit/audit/plugin calls
      return { id, title: input.title };
    },
  }),
};

export const notesRef = pluginRef<'notes', typeof services>('notes'); // for other plugins

export const notes = () =>
  definePlugin({
    id: 'notes',
    version: '0.1.0',
    services,
    events: { noteCreated },
    migrations: { folder: new URL('../migrations/', import.meta.url) },
  });
```

Rules for plugin authors:

- **Await everything** you start through `ctx` (`emit`, `audit`, `ctx.plugin(...)` calls). A
  handler that returns with work still pending fails with `INTERNAL`.
- **No effects outside the transaction** in handlers, hooks and sync listeners (HTTP calls,
  email, files). Calls may be retried on deadlock. Put such effects in async listeners, which run
  after commit, at least once, and must be idempotent.
- **Plugins are trusted code.** Internal calls (`ctx.plugin(ref)`) skip authorization; the entry
  call's permission covers the whole operation.
- A plugin may only call plugins in its `dependsOn` (`PLUGIN_NOT_DEPENDENCY` otherwise) and only
  emit its own events.

## Main pieces

| API                                                 | What it does                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------- |
| `core.api.<plugin>.<service>(input, callCtx)`       | Entry call: validate, authorize, idempotency, hooks, handler, one transaction     |
| `core.transaction(callCtx, fn)`                     | Several entry calls in one transaction; retried as a whole on deadlock            |
| `core.handler(request)`                             | Fetch-API handler for plugins' `endpoints`; `Idempotency-Key` header supported    |
| `core.start()` / `core.stop()`                      | Async dispatcher (LISTEN/NOTIFY wake-up with polling fallback)                    |
| `core.events.drain()` / `.cleanup()` / `.lag()`     | Deliver now (tests), delete delivered events, report horizon stalls               |
| `core.idempotency.cleanup()`                        | Delete expired idempotency records (schedule it)                                  |
| `core.migrate()` / `.migrationStatus()` / `.seed()` | Per-plugin drizzle-kit migrations, recorded with a hash                           |
| `defineError(code, { status })`                     | Typed errors with stable codes and i18n keys                                      |
| `extensionPoint`, `contribute`, `extensionField`    | Extension points (one / optional-one / many) and namespaced `customFields` fields |
| `belowHorizon`, `afterCursor`                       | The commit-order rule shared with platform's change feeds                         |
| `counterbook/money`                                 | `Money` (bigint minor units), `Decimal`, `allocate`, Zod schemas for amounts      |

## CLI

```sh
counterbook migrate --config ./counterbook.config.js        # apply pending migrations
counterbook migrate --status --config ./counterbook.config.js
counterbook seed --config ./counterbook.config.js
```

The config module default-exports the core. For a TypeScript config, run the CLI through a
loader: `node --import tsx node_modules/counterbook/dist/cli.js migrate --config ./counterbook.config.ts`.

## Operating notes

- Set `idle_in_transaction_session_timeout` and a `statement_timeout` for the application role.
  Any long writing transaction anywhere on the Postgres server pauses async delivery until it
  ends (nothing is lost); `core.events.lag()` shows the blocker.
- Schedule `core.events.cleanup()` and `core.idempotency.cleanup()` (for example daily).

## Tables

`cb_core.migration`, `cb_core.processed_request`, `cb_core.event_log`,
`cb_core.event_delivery`.
