// SPDX-License-Identifier: MIT
import { createServer } from 'node:http';
import { createCore, drizzleAdapter } from 'counterbook';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { hostPlugins } from './plugins.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: hostPlugins(),
  http: {
    basePath: '/api',
    resolveCallContext: (req) => {
      const userId = req.headers.get('x-demo-user');
      const organizationId = req.headers.get('x-demo-organization');
      return Promise.resolve(
        userId && organizationId ? { actor: { type: 'user', userId }, organizationId } : null,
      );
    },
  },
});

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

// Housekeeping: drop idempotency records past their retention (30 days by
// default, `createCore({ idempotency: { retentionMs } })`) and delivered outbox events past
// theirs. Hourly is plenty; a host with a job scheduler runs the same two calls from there.
const HOUR_MS = 60 * 60 * 1000;
const housekeeping = setInterval(() => {
  void (async () => {
    try {
      const records = await core.idempotency.cleanup();
      const events = await core.events.cleanup();
      if (records || events)
        console.log(`cleanup: ${String(records)} idempotency records, ${String(events)} events`);
    } catch (err) {
      console.error('cleanup failed', err);
    }
  })();
}, HOUR_MS);
housekeeping.unref();

await core.start();
server.listen(Number(process.env.PORT ?? 3000), () => {
  console.log(`counterbook host app on http://localhost:${process.env.PORT ?? 3000}/api`);
});
