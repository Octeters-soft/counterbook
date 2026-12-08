// SPDX-License-Identifier: MIT
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

declare module 'vitest' {
  export interface ProvidedContext {
    counterbookDatabaseUrl: string;
  }
}

interface ProvideTarget {
  provide(key: 'counterbookDatabaseUrl', value: string): void;
}

export const POSTGRES_IMAGE = 'postgres:16-alpine';

export default async function setup(project: ProvideTarget): Promise<() => Promise<void>> {
  const existing = process.env.COUNTERBOOK_TEST_DATABASE_URL;
  if (existing) {
    project.provide('counterbookDatabaseUrl', existing);
    return async () => {};
  }
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withCommand(['postgres', '-c', 'max_connections=500', '-c', 'fsync=off'])
    .start();
  project.provide('counterbookDatabaseUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
