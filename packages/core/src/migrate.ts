// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { query } from './db.js';
import { sha256 } from './json.js';
import type { AnyPgDatabase, DbTransaction, Logger } from './plugin.js';
import type { Registry } from './registry.js';
import { CORE_ID } from './registry.js';
import { migration } from './system-tables.js';

export const coreMigrationsFolder = new URL('../migrations/', import.meta.url);

export class MigrationError extends Error {
  override name = 'MigrationError';
}

export interface MigrateOptions {
  readonly log?: Logger;
  readonly requiredTables?: readonly string[];
}

export interface MigrationRef {
  readonly plugin: string;
  readonly tag: string;
}

export interface MigrationReport {
  readonly applied: readonly MigrationRef[];
}

export interface MigrationStatus {
  readonly applied: readonly MigrationRef[];
  readonly pending: readonly MigrationRef[];
  readonly changed: readonly MigrationRef[];
}

interface MigrationFile {
  readonly tag: string;
  readonly sha256: string;
  readonly statements: readonly string[];
}

interface Source {
  readonly plugin: string;
  readonly files: readonly MigrationFile[];
}

interface Journal {
  entries: { idx: number; tag: string; breakpoints?: boolean }[];
}

const BREAKPOINT = '--> statement-breakpoint';

async function readFolder(plugin: string, folder: URL): Promise<Source> {
  const base = folder.href.endsWith('/') ? folder : new URL(`${folder.href}/`);
  let journal: Journal;
  try {
    journal = JSON.parse(await readFile(new URL('meta/_journal.json', base), 'utf8')) as Journal;
  } catch (err) {
    throw new MigrationError(`Cannot read the drizzle-kit journal of "${plugin}" in ${base.href}`, {
      cause: err,
    });
  }
  const files: MigrationFile[] = [];
  for (const entry of [...journal.entries].sort((a, b) => a.idx - b.idx)) {
    const text = await readFile(new URL(`${entry.tag}.sql`, base), 'utf8');
    files.push({
      tag: entry.tag,
      sha256: sha256(text),
      statements: text
        .split(BREAKPOINT)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) =>
          s.replace(/^CREATE SCHEMA ("[^"]+")\s*;?$/i, 'CREATE SCHEMA IF NOT EXISTS $1;'),
        ),
    });
  }
  return { plugin, files };
}

async function readSources(registry: Registry): Promise<Source[]> {
  const sources = [await readFolder(CORE_ID, coreMigrationsFolder)];
  for (const p of registry.plugins) {
    if (p.migrations) sources.push(await readFolder(p.id, p.migrations.folder));
  }
  return sources;
}

async function bootstrap(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS cb_core`);
  await tx.execute(sql`CREATE TABLE IF NOT EXISTS cb_core.migration (
    plugin_id text NOT NULL,
    tag text NOT NULL,
    sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (plugin_id, tag)
  )`);
}

async function appliedFor(
  db: AnyPgDatabase | DbTransaction,
  plugin: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({ tag: migration.tag, sha256: migration.sha256 })
    .from(migration)
    .where(eq(migration.pluginId, plugin));
  return new Map(rows.map((r) => [r.tag, r.sha256]));
}

export async function migrate(
  db: AnyPgDatabase,
  registry: Registry,
  options: MigrateOptions = {},
): Promise<MigrationReport> {
  const sources = await readSources(registry);

  for (const table of options.requiredTables ?? []) {
    const name = table.includes('.') ? table : `"${table.replace(/"/g, '""')}"`;
    const [row] = await query<{ found: string | null }>(
      db,
      sql`SELECT to_regclass(${name})::text AS found`,
    );
    if (!row?.found) {
      throw new MigrationError(
        `Table "${table}" does not exist. Run better-auth's migrations first (for example \`npx @better-auth/cli migrate\`), then run \`counterbook migrate\` again.`,
      );
    }
  }

  const applied: MigrationRef[] = [];
  for (const source of sources) {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended('counterbook.migrate', 0))`,
      );
      await bootstrap(tx);
      const done = await appliedFor(tx, source.plugin);
      for (const file of source.files) {
        const recorded = done.get(file.tag);
        if (recorded !== undefined) {
          if (recorded !== file.sha256) {
            throw new MigrationError(
              `Migration ${source.plugin}/${file.tag} was already applied but its file has changed. Never edit an applied migration; add a new one.`,
            );
          }
          continue;
        }
        for (const statement of file.statements) await tx.execute(sql.raw(statement));
        await tx
          .insert(migration)
          .values({ pluginId: source.plugin, tag: file.tag, sha256: file.sha256 });
        applied.push({ plugin: source.plugin, tag: file.tag });
        options.log?.info('applied migration', { plugin: source.plugin, tag: file.tag });
      }
    });
  }
  return { applied };
}

export async function migrationStatus(
  db: AnyPgDatabase,
  registry: Registry,
): Promise<MigrationStatus> {
  const sources = await readSources(registry);
  const [exists] = await query<{ found: string | null }>(
    db,
    sql`SELECT to_regclass('cb_core.migration')::text AS found`,
  );
  const result = {
    applied: [] as MigrationRef[],
    pending: [] as MigrationRef[],
    changed: [] as MigrationRef[],
  };
  for (const source of sources) {
    const done = exists?.found ? await appliedFor(db, source.plugin) : new Map<string, string>();
    for (const file of source.files) {
      const ref = { plugin: source.plugin, tag: file.tag };
      const recorded = done.get(file.tag);
      if (recorded === undefined) result.pending.push(ref);
      else if (recorded !== file.sha256) result.changed.push(ref);
      else result.applied.push(ref);
    }
  }
  return result;
}

export async function seed(db: AnyPgDatabase, registry: Registry, log: Logger): Promise<void> {
  for (const plugin of registry.plugins) {
    const run = plugin.seed?.bind(plugin);
    if (!run) continue;
    await db.transaction(async (tx) => {
      await run({ tx, log: log.child({ plugin: plugin.id }) });
    });
    log.info('seeded', { plugin: plugin.id });
  }
}
