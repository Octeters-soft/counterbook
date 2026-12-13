// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import type { SubmissionSubject } from '@counterbook/accounting';
import { z } from 'zod';

/** A money string, compared in the organization's functional currency. */
const MoneyText = z.string().regex(/^\d{1,15}(\.\d{1,8})?$/, 'a non-negative money amount');
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');
const Id = z.string().min(1).max(200);

/** A rule or stage condition: plain data, never code. */
export type Condition =
  | { readonly all: readonly Condition[] }
  | { readonly any: readonly Condition[] }
  | { readonly not: Condition }
  | { readonly amountGte: string }
  | { readonly amountLt: string }
  | { readonly scopeIn: readonly string[]; readonly includeDescendants?: boolean | undefined }
  | { readonly dimensionIn: { readonly key: string; readonly values: readonly string[] } }
  | { readonly partyIn: readonly string[] }
  | { readonly predicate: string; readonly params?: unknown };

export const ConditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(ConditionSchema).min(1).max(20) }),
    z.strictObject({ any: z.array(ConditionSchema).min(1).max(20) }),
    z.strictObject({ not: ConditionSchema }),
    z.strictObject({ amountGte: MoneyText }),
    z.strictObject({ amountLt: MoneyText }),
    z.strictObject({
      scopeIn: z.array(z.uuid()).min(1).max(100),
      includeDescendants: z.boolean().optional(),
    }),
    z.strictObject({
      dimensionIn: z.strictObject({
        key: Id,
        values: z.array(z.string().max(200)).min(1).max(100),
      }),
    }),
    z.strictObject({ partyIn: z.array(Id).min(1).max(100) }),
    z.strictObject({ predicate: Id, params: z.unknown().optional() }),
  ]),
);

export const MAX_CONDITION_DEPTH = 8;

/** Who approves: everyone holding a role, or one member. */
export const ApproverSchema = z.union([
  z.strictObject({
    role: z.string().min(1).max(100),
    /** `document`: grants at the document's scopes count too; `organization`: only org-wide. */
    scope: z.enum(['document', 'organization']).default('organization'),
  }),
  z.strictObject({ user: Id }),
]);
export type Approver = z.output<typeof ApproverSchema>;

export const StepSchema = z.strictObject({
  approvers: z.array(ApproverSchema).min(1).max(20),
  mode: z.enum(['anyOf', 'allOf']).default('anyOf'),
  escalateAfterHours: z.number().positive().max(8760).optional(),
  escalateTo: ApproverSchema.optional(),
});
export type Step = z.output<typeof StepSchema>;

export const StageSchema = z.strictObject({
  name: z.string().max(100).optional(),
  steps: z.array(StepSchema).min(1).max(10),
  /** A stage whose condition is false is skipped. */
  when: ConditionSchema.optional(),
  /** Only on the last stage: its approvers exclude anyone who approved an earlier stage. */
  finalSignOff: z.boolean().optional(),
});
export type Stage = z.output<typeof StageSchema>;

export const RuleFields = z.object({
  documentType: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  priority: z.int().min(0).max(1_000_000),
  condition: ConditionSchema.optional(),
  stages: z.array(StageSchema).min(1).max(10),
  allowSelfApproval: z.boolean().optional(),
  effectiveFrom: IsoDate.optional(),
  effectiveTo: IsoDate.optional(),
});
export type RuleFields = z.output<typeof RuleFields>;

/** A submission subject as stored on a request: amounts as strings. */
export const StoredSubject = z.object({
  documentType: z.string(),
  documentId: z.string(),
  number: z.string().nullable(),
  amount: z.string(),
  currency: z.string(),
  functionalAmount: z.string().optional(),
  partyId: z.string().optional(),
  dimensions: z.record(z.string(), z.string()),
  postingDate: z.string(),
  createdBy: z.unknown(),
});
export type StoredSubject = z.output<typeof StoredSubject>;

export function storeSubject(subject: SubmissionSubject): StoredSubject {
  return {
    documentType: subject.documentType,
    documentId: subject.documentId,
    number: subject.number,
    amount: subject.amount.toString(),
    currency: subject.currency,
    ...(subject.functionalAmount === undefined
      ? {}
      : { functionalAmount: subject.functionalAmount.toString() }),
    ...(subject.partyId === undefined ? {} : { partyId: subject.partyId }),
    dimensions: { ...subject.dimensions },
    postingDate: subject.postingDate,
    createdBy: subject.createdBy ?? null,
  };
}

export function loadSubject(stored: StoredSubject): SubmissionSubject {
  return {
    documentType: stored.documentType,
    documentId: stored.documentId,
    number: stored.number,
    amount: BigInt(stored.amount),
    currency: stored.currency,
    ...(stored.functionalAmount === undefined
      ? {}
      : { functionalAmount: BigInt(stored.functionalAmount) }),
    ...(stored.partyId === undefined ? {} : { partyId: stored.partyId }),
    dimensions: stored.dimensions,
    postingDate: stored.postingDate,
    createdBy: stored.createdBy,
  };
}

/**
 * A condition a plugin contributes, named in rules as `{ predicate: id, params }`.
 * It runs in the submitting transaction and must only read.
 */
export interface ApprovalConditionPredicate<P = unknown> {
  readonly id: string;
  readonly params: z.ZodType<P>;
  evaluate(ctx: ServiceContext, subject: SubmissionSubject, params: P): Promise<boolean>;
}

export const approvalPredicatesPoint = extensionPoint<ApprovalConditionPredicate>(
  'platform.approvalPredicates',
  { cardinality: 'many' },
);

export const ApprovalNoApprover = defineError<{ stage: number; step: number }>(
  'APPROVAL_NO_APPROVER',
  {
    status: 422,
    message:
      'No one can approve step {step} of stage {stage}; check the approval rule or add approvers.',
  },
);
export const ApprovalRuleInvalid = defineError<{ reason: string }>('APPROVAL_RULE_INVALID', {
  status: 422,
  message: 'This approval rule, delegation or action is not valid: {reason}.',
});
export const ApprovalPending = defineError<{
  documentType: string;
  documentId: string;
  requestId: string;
}>('APPROVAL_PENDING', {
  status: 409,
  message:
    '{documentType} {documentId} is waiting for approval (request {requestId}); wait for it to be decided.',
});
export const ApprovalNotAssignee = defineError<{ taskId: string }>('APPROVAL_NOT_ASSIGNEE', {
  status: 403,
  message: 'Approval task {taskId} is not assigned to you.',
});
export const ApprovalTaskClosed = defineError<{ taskId: string; status: string }>(
  'APPROVAL_TASK_CLOSED',
  {
    status: 409,
    message: 'Approval task {taskId} is already {status} and can no longer be acted on.',
  },
);
export const ApprovalRequestClosed = defineError<{ requestId: string; status: string }>(
  'APPROVAL_REQUEST_CLOSED',
  {
    status: 409,
    message: 'Approval request {requestId} is already {status} and can no longer be acted on.',
  },
);
export const ApprovalNotFound = defineError<{ id: string }>('APPROVAL_NOT_FOUND', {
  status: 404,
  message: 'Approval {id} was not found.',
});

export const approvalRequested = defineEvent({
  type: 'platform.approval.requested',
  version: 1,
  schema: z.object({
    requestId: z.string(),
    documentType: z.string(),
    documentId: z.string(),
    ruleId: z.string(),
  }),
});
export const approvalTaskAssigned = defineEvent({
  type: 'platform.approval.taskAssigned',
  version: 1,
  schema: z.object({
    requestId: z.string(),
    taskId: z.string(),
    assigneeUserId: z.string(),
    stage: z.number().int(),
    step: z.number().int(),
    dueAt: z.string().nullable(),
  }),
});
export const approvalDecided = defineEvent({
  type: 'platform.approval.decided',
  version: 1,
  schema: z.object({
    requestId: z.string(),
    documentType: z.string(),
    documentId: z.string(),
    outcome: z.enum(['approved', 'rejected', 'cancelled']),
  }),
});
export const approvalOverdue = defineEvent({
  type: 'platform.approval.overdue',
  version: 1,
  schema: z.object({
    requestId: z.string(),
    taskId: z.string(),
    assigneeUserId: z.string(),
    dueAt: z.string(),
  }),
});

export const approvalEvents = {
  approvalRequested,
  approvalTaskAssigned,
  approvalDecided,
  approvalOverdue,
};
