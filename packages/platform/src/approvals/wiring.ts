// SPDX-License-Identifier: MIT
import { contribute, pluginRef } from '@counterbook/core';
import type { Contribution, HookRegistration } from '@counterbook/core';
import type { ApprovableDocuments, SubmissionCheck } from '@counterbook/accounting';
import { finish, openRequestFor } from './engine.js';
import type { Descriptors } from './engine.js';
import { ApprovalPending, storeSubject } from './model.js';
import type { ApprovalServices } from './services.js';

/** The id of the check platform adds to every family the host lists. */
export const APPROVALS_CHECK_ID = 'platform.approvals';

const approvalsRef = pluginRef<'platform', Pick<ApprovalServices, 'openApprovalRequest'>>(
  'platform',
);

export interface ApprovalsOptions {
  /** The document families to put under approval, e.g. `[accountingApprovables]`. */
  readonly documents: readonly ApprovableDocuments[];
}

/** Indexes the families by document type; one document type belongs to one family. */
export function descriptorsOf(options: ApprovalsOptions | undefined): Descriptors {
  const byType = new Map<string, ApprovableDocuments>();
  for (const family of options?.documents ?? []) {
    for (const type of family.documentTypes) {
      const other = byType.get(type);
      if (other) {
        throw new Error(
          `platform({ approvals }): "${type}" is listed by both ${other.plugin} and ${family.plugin}`,
        );
      }
      byType.set(type, family);
    }
  }
  return byType;
}

/** The approval check, added to each family's check point. */
function approvalsCheck(family: ApprovableDocuments): SubmissionCheck {
  return {
    id: APPROVALS_CHECK_ID,
    documentTypes: family.documentTypes,
    async check(ctx, subject) {
      const result = await ctx.plugin(approvalsRef).openApprovalRequest(storeSubject(subject));
      return result.held && result.requestId
        ? { decision: 'hold', reason: `approval:${result.requestId}` }
        : { decision: 'proceed' };
    },
  };
}

export function approvalContributions(options: ApprovalsOptions | undefined): Contribution[] {
  return (options?.documents ?? []).map((family) =>
    contribute(family.checks, approvalsCheck(family)),
  );
}

/**
 * The family resume services are refused while a request is open; cancelling a held document
 * cancels its request.
 */
export function approvalHooks(
  options: ApprovalsOptions | undefined,
  descriptors: Descriptors,
): HookRegistration[] {
  const hooks: HookRegistration[] = [];
  for (const family of options?.documents ?? []) {
    for (const ref of family.resumeServices) {
      hooks.push({
        target: ref.service,
        when: 'before',
        async handler(input, ctx) {
          const doc = ref.documentOf(input);
          if (!doc) return undefined;
          const open = await openRequestFor(
            ctx,
            doc.documentType ?? family.documentTypes,
            doc.documentId,
          );
          if (open) {
            throw new ApprovalPending({
              documentType: open.documentType,
              documentId: doc.documentId,
              requestId: open.id,
            });
          }
          return undefined;
        },
      });
    }
    for (const ref of family.cancelServices) {
      hooks.push({
        target: ref.service,
        when: 'after',
        async handler({ input }, ctx) {
          const doc = ref.documentOf(input);
          if (!doc) return;
          const open = await openRequestFor(
            ctx,
            doc.documentType ?? family.documentTypes,
            doc.documentId,
            true,
          );
          if (!open) return;
          await finish(ctx, open, 'cancelled', {
            reason: 'The document was cancelled',
            descriptors,
            resume: false,
          });
        },
      });
    }
  }
  return hooks;
}

/** The plugins platform calls (to resume) and that call platform (to open requests). */
export function familiesOf(options: ApprovalsOptions | undefined): string[] {
  return [...new Set((options?.documents ?? []).map((f) => f.plugin))];
}
