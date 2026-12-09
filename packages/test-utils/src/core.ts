// SPDX-License-Identifier: MIT
import { createCore, drizzleAdapter, coreMigrationsFolder } from '@counterbook/core';
import type { Core, CoreConfig, PluginDefinition } from '@counterbook/core';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { inject } from 'vitest';
import { createTestDatabase, hashMigrationFolders } from './database.js';

declare module 'vitest' {
  export interface ProvidedContext {
    counterbookDatabaseUrl: string;
  }
}

export interface TestCore<P extends readonly PluginDefinition[]> {
  readonly core: Core<P>;
  readonly db: NodePgDatabase;
  readonly pool: pg.Pool;
  readonly url: string;
  close(): Promise<void>;
}

export type TestCoreConfig<P extends readonly PluginDefinition[]> = Omit<
  CoreConfig<P>,
  'database'
> & {
  readonly poolSize?: number;
};

export function testDatabaseUrl(): string {
  const fromEnv = process.env.COUNTERBOOK_TEST_DATABASE_URL;
  if (fromEnv) return fromEnv;
  const provided = inject('counterbookDatabaseUrl');
  if (!provided) {
    throw new Error(
      "No test database: add 'counterbook/test-utils/global-setup' to Vitest's globalSetup or set COUNTERBOOK_TEST_DATABASE_URL.",
    );
  }
  return provided;
}

export async function createTestCore<const P extends readonly PluginDefinition[]>(
  config: TestCoreConfig<P>,
): Promise<TestCore<P>> {
  const adminUrl = testDatabaseUrl();
  const folders = [
    coreMigrationsFolder,
    ...config.plugins.flatMap((p) => (p.migrations ? [p.migrations.folder] : [])),
  ];
  const ids = config.plugins.map((p) => `${p.id}@${p.version}`).join(',');
  const templateName = `oc_tpl_${(await hashMigrationFolders(folders)).slice(0, 12)}_${hashIds(ids)}`;

  const database = await createTestDatabase({
    adminUrl,
    templateName,
    prepare: async (url) => {
      const pool = new pg.Pool({ connectionString: url, max: 2 });
      try {
        const core = createCore({
          ...config,
          logLevel: 'warn',
          database: drizzleAdapter(drizzle({ client: pool })),
        });
        await core.migrate({ requiredTables: [] });
      } finally {
        await pool.end();
      }
    },
  });

  const pool = new pg.Pool({ connectionString: database.url, max: config.poolSize ?? 10 });
  // An idle client emits `error` when its backend is shut down (database drop, container stop).
  // With no listener that becomes an unhandled error after the assertions have already passed.
  pool.on('error', (err) => {
    const code = (err as { code?: string }).code;
    if (code === '57P01' || code === '57P02' || code === '57P03') return;
    throw err;
  });
  const db = drizzle({ client: pool });
  const core = createCore({ logLevel: 'warn', ...config, database: drizzleAdapter(db) });
  return {
    core,
    db,
    pool,
    url: database.url,
    close: async () => {
      await core.stop();
      await pool.end();
      await database.drop();
    },
  };
}

function hashIds(ids: string): string {
  let h = 0;
  for (let i = 0; i < ids.length; i++) h = (Math.imul(h, 31) + ids.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}
