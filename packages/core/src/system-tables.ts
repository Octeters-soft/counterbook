// SPDX-License-Identifier: MIT
import { integer, pgSchema, pgView, text, timestamp } from 'drizzle-orm/pg-core';

export const migration = pgSchema('cb_core').table('migration', {
  pluginId: text('plugin_id').notNull(),
  tag: text('tag').notNull(),
  sha256: text('sha256').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

export const pgStatActivity = pgView('pg_stat_activity', {
  pid: integer('pid').notNull(),
  state: text('state'),
  backendXid: text('backend_xid'),
  xactStart: timestamp('xact_start', { withTimezone: true }),
}).existing();

export const pgPreparedXacts = pgView('pg_prepared_xacts', {
  gid: text('gid').notNull(),
  prepared: timestamp('prepared', { withTimezone: true }).notNull(),
}).existing();
