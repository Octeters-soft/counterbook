// SPDX-License-Identifier: MIT
import type { ApprovableDocuments } from '@counterbook/accounting';
import { pluginRef } from '@counterbook/core';
import type { countServices } from './counts.js';
import { submissionChecksPoint } from './model.js';
import type { movementServices } from './movements.js';
import { MOVEMENT_KINDS } from './schema.js';

const COUNT = 'inventory.count';
const self = pluginRef<
  'inventory',
  Pick<typeof movementServices, 'resumeMovement'> & Pick<typeof countServices, 'resumeCount'>
>('inventory');

const field = (name: string) => (input: unknown) => {
  const id = (input as Record<string, unknown> | null)?.[name];
  return typeof id === 'string' ? { documentId: id } : null;
};

/**
 * Stock movements and counts under an approvals engine: pass it to
 * `platform({ approvals: { documents: [inventoryApprovables] } })`.
 */
export const inventoryApprovables: ApprovableDocuments = {
  plugin: 'inventory',
  documentTypes: [...MOVEMENT_KINDS.map((k) => `inventory.${k}`), COUNT],
  checks: submissionChecksPoint,
  resumeServices: [
    { service: 'inventory.resumeMovement', documentOf: field('movementId') },
    { service: 'inventory.resumeCount', documentOf: field('stockCountId') },
  ],
  cancelServices: [
    { service: 'inventory.cancelMovement', documentOf: field('movementId') },
    { service: 'inventory.cancelCount', documentOf: field('stockCountId') },
  ],
  async resume(ctx, input) {
    const reason = input.reason ? { reason: input.reason.slice(0, 500) } : {};
    if (input.documentType === COUNT) {
      await ctx
        .plugin(self)
        .resumeCount({ stockCountId: input.documentId, outcome: input.outcome, ...reason });
    } else {
      await ctx
        .plugin(self)
        .resumeMovement({ movementId: input.documentId, outcome: input.outcome, ...reason });
    }
  },
};
