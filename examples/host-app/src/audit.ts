// SPDX-License-Identifier: MIT
import { auditSinkPoint, contribute, definePlugin, uuidv7 } from 'counterbook';
import { auditRecord } from './audit-schema.js';

export { auditRecord } from './audit-schema.js';

/**
 * An example audit trail for the host: every `ctx.audit` call becomes a row in an
 * append-only table, in the same transaction as the change it records. Core has no audit table
 * of its own.
 */
export function exampleAuditTrail() {
  return definePlugin({
    id: 'host-audit',
    version: '0.1.0',
    schema: { auditRecord },
    migrations: { folder: new URL('../migrations/', import.meta.url) },
    contributes: [
      contribute(auditSinkPoint, {
        async record(record, ctx) {
          await ctx.tx.insert(auditRecord).values({
            id: uuidv7(),
            organizationId: ctx.organizationId,
            action: record.action,
            entityType: record.entity?.type ?? null,
            entityId: record.entity?.id ?? null,
            data: record.data ?? {},
            actor: ctx.actor,
            service: ctx.service,
            pluginId: ctx.pluginId,
            callId: ctx.callId,
          });
        },
      }),
    ],
  });
}
