// SPDX-License-Identifier: MIT
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export interface TestDatabase {
  readonly url: string;
  readonly name: string;
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function admin<T>(adminUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function hashMigrationFolders(folders: readonly URL[]): Promise<string> {
  const h = createHash('sha256');
  for (const folder of folders) {
    h.update(folder.href);
    const base = folder.href.endsWith('/') ? folder : new URL(`${folder.href}/`);
    for (const name of (await readdir(base)).filter((n) => n.endsWith('.sql')).sort()) {
      h.update(name);
      h.update(await readFile(new URL(name, base)));
    }
  }
  return h.digest('hex').slice(0, 16);
}

export async function createTestDatabase(args: {
  adminUrl: string;
  templateName: string;
  prepare: (url: string) => Promise<void>;
}): Promise<TestDatabase> {
  const { adminUrl, templateName } = args;
  await admin(adminUrl, async (client) => {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [templateName]);
    try {
      const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        templateName,
      ]);
      if (!rowCount) {
        await client.query(`CREATE DATABASE ${quoteIdent(templateName)}`);
        try {
          await args.prepare(withDatabase(adminUrl, templateName));
        } catch (err) {
          await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(templateName)} WITH (FORCE)`);
          throw err;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [templateName]);
    }
  });

  const name = `oc_test_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await admin(adminUrl, async (client) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await client.query(
          `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(templateName)}`,
        );
        return;
      } catch (err) {
        if ((err as { code?: string }).code === '55006' && attempt < 20) {
          await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
          continue;
        }
        throw err;
      }
    }
  });
  return {
    url: withDatabase(adminUrl, name),
    name,
    drop: () =>
      admin(adminUrl, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      }),
  };
}
