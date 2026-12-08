// SPDX-License-Identifier: MIT
import type { SQL } from 'drizzle-orm';
import type { AnyPgDatabase, DbTransaction } from './plugin.js';

export interface DatabaseAdapter {
  readonly kind: 'drizzle-pg';
  readonly db: AnyPgDatabase;
}

export function drizzleAdapter(db: AnyPgDatabase): DatabaseAdapter {
  return { kind: 'drizzle-pg', db };
}

type Executor = AnyPgDatabase | DbTransaction;

export async function query<T = Record<string, unknown>>(
  db: Executor,
  statement: SQL,
): Promise<T[]> {
  const result: unknown = await db.execute(statement);
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

export function rowCount(result: unknown): number {
  if (Array.isArray(result)) return (result as { count?: number }).count ?? result.length;
  return (result as { rowCount?: number | null }).rowCount ?? 0;
}

export async function execute(db: Executor, statement: SQL): Promise<number> {
  return rowCount(await db.execute(statement));
}

export function pgErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let i = 0; i < 5 && current; i++) {
    if (typeof current === 'object' && 'code' in current) {
      const code = current.code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function isRetryable(err: unknown): boolean {
  const code = pgErrorCode(err);
  return code === '40001' || code === '40P01';
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
