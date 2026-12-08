// SPDX-License-Identifier: MIT
import { index, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const hostAudit = pgSchema('host_audit');

/** The example audit trail: append-only, one row per `ctx.audit` call. */
export const auditRecord = hostAudit.table(
  'audit_record',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    data: jsonb('data').notNull().default({}),
    actor: jsonb('actor').notNull(),
    service: text('service').notNull(),
    pluginId: text('plugin_id').notNull(),
    callId: text('call_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_record_entity_idx').on(t.organizationId, t.entityType, t.entityId)],
);
