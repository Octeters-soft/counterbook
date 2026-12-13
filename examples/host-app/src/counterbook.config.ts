// SPDX-License-Identifier: MIT
import { createCore, drizzleAdapter } from 'counterbook';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { hostPlugins } from './plugins.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('Set DATABASE_URL');

export const pool = new pg.Pool({ connectionString });

export const core = createCore({
  database: drizzleAdapter(drizzle({ client: pool })),
  plugins: hostPlugins(),
  http: { basePath: '/api' },
});

export default core;
