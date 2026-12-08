// SPDX-License-Identifier: MIT
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins/organization';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { counterbookOrganizationHooks } from 'counterbook/platform/better-auth';
import type { PruningCore } from 'counterbook/platform/better-auth';

/**
 * better-auth's `member` table as its CLI generates it for Drizzle. Only `organizationId`,
 * `userId` and `role` are read by counterbook.
 */
export const authMember = pgTable('member', {
  id: text('id').primaryKey(),
  organizationId: text('organizationId').notNull(),
  userId: text('userId').notNull(),
  role: text('role').notNull(),
  createdAt: timestamp('createdAt').notNull(),
});

export interface HostAuthOptions {
  readonly pool: pg.Pool;
  readonly secret: string;
  readonly baseURL: string;
  /** The core, read when a hook runs: better-auth is created first, the core needs it. */
  readonly core: () => PruningCore;
}

/** better-auth with email sign-in and organizations, on the host's own database. */
export function createHostAuth(options: HostAuthOptions) {
  return betterAuth({
    database: options.pool,
    baseURL: options.baseURL,
    basePath: '/api/auth',
    secret: options.secret,
    emailAndPassword: { enabled: true },
    telemetry: { enabled: false },
    logger: { level: 'error' },
    plugins: [organization({ organizationHooks: counterbookOrganizationHooks(options.core) })],
  });
}

export type HostAuth = ReturnType<typeof createHostAuth>;

/** One handler for the host: `/api/auth/*` to better-auth, the rest of `/api` to counterbook. */
export function hostHandler(
  auth: { handler(request: Request): Promise<Response> },
  core: { handler(request: Request): Promise<Response> },
): (request: Request) => Promise<Response> {
  return (request) => {
    const { pathname } = new URL(request.url);
    return pathname.startsWith('/api/auth/') ? auth.handler(request) : core.handler(request);
  };
}
