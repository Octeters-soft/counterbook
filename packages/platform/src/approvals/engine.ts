// SPDX-License-Identifier: MIT
import { Conflict, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import type { ApprovableDocuments, SubmissionSubject } from '@counterbook/accounting';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { identityPoint } from '../model.js';
import type { IdentityProvider } from '../model.js';
import {
  approvalHistory,
  approvalDelegation,
  approvalRequest,
  approvalRule,
  approvalTask,
  roleAssignment,
  role,
  scopeHierarchy,
} from '../schema.js';
import { ConditionEvaluator, subjectScopes } from './conditions.js';
import {
  ApprovalNoApprover,
  ApprovalNotAssignee,
  ApprovalNotFound,
  ApprovalRequestClosed,
  ApprovalRuleInvalid,
  ApprovalTaskClosed,
  approvalDecided,
  approvalOverdue,
  approvalRequested,
  approvalTaskAssigned,
  loadSubject,
} from './model.js';
import type { Approver, Condition, Stage, StoredSubject } from './model.js';

export type RequestRow = typeof approvalRequest.$inferSelect;
export type TaskRow = typeof approvalTask.$inferSelect;
export type RuleRow = typeof approvalRule.$inferSelect;

/** The rule as it was when the request opened. */
export interface RuleSnapshot {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly condition: Condition | null;
  readonly stages: readonly Stage[];
  readonly allowSelfApproval: boolean;
  /** Indexes of the stages whose `when` held at submission; the others are skipped. */
  readonly activeStages: readonly number[];
}

/** The document families the host put under approval, by document type. */
export type Descriptors = ReadonlyMap<string, ApprovableDocuments>;

const HOUR_MS = 3_600_000;

export function identityOf(ctx: ServiceContext): IdentityProvider {
  const identity = ctx.extensions(identityPoint)[0];
  if (!identity) throw new Error('unreachable: platform contributes its identity provider');
  return identity;
}

export function userIdOf(actor: unknown): string | null {
  if (typeof actor !== 'object' || actor === null) return null;
  const a = actor as { type?: unknown; userId?: unknown };
  return a.type === 'user' && typeof a.userId === 'string' ? a.userId : null;
}

export function snapshotOf(request: RequestRow): RuleSnapshot {
  return request.ruleSnapshot as RuleSnapshot;
}

async function isMember(ctx: ServiceContext, userId: string): Promise<boolean> {
  return (await identityOf(ctx).membership(ctx.tx, ctx.organizationId, userId)).member;
}

async function action(
  ctx: ServiceContext,
  requestId: string,
  kind: string,
  extra: { taskId?: string; stage?: number; comment?: string | null; data?: unknown } = {},
): Promise<void> {
  await ctx.tx.insert(approvalHistory).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    requestId,
    taskId: extra.taskId ?? null,
    kind,
    actor: ctx.actor,
    stage: extra.stage ?? null,
    comment: extra.comment ?? null,
    data: extra.data ?? null,
  });
}

/** Scopes at or above the subject's scopes: a grant or delegation there covers the document. */
export async function coveringScopes(
  ctx: ServiceContext,
  scopes: readonly string[],
): Promise<string[]> {
  if (scopes.length === 0) return [];
  const rows = await ctx.tx
    .selectDistinct({ id: scopeHierarchy.ancestorId })
    .from(scopeHierarchy)
    .where(
      and(
        eq(scopeHierarchy.organizationId, ctx.organizationId),
        inArray(scopeHierarchy.descendantId, [...scopes]),
      ),
    );
  return rows.map((r) => r.id);
}

/** What resolving approvers needs to know about one request's document. */
interface Reach {
  readonly documentType: string;
  /** Scopes at or above the document's scopes. */
  readonly covering: readonly string[];
}

async function reachOf(ctx: ServiceContext, subject: SubmissionSubject): Promise<Reach> {
  return {
    documentType: subject.documentType,
    covering: await coveringScopes(ctx, await subjectScopes(ctx, subject)),
  };
}

/** Every member an approver entry names. Unknown roles are rule errors. */
export async function resolveApprover(
  ctx: ServiceContext,
  approver: Approver,
  reach: Reach,
): Promise<string[]> {
  if ('user' in approver) return (await isMember(ctx, approver.user)) ? [approver.user] : [];
  const [found] = await ctx.tx
    .select({ id: role.id })
    .from(role)
    .where(and(eq(role.organizationId, ctx.organizationId), eq(role.key, approver.role)));
  const fromIdentity =
    (await identityOf(ctx).membersWithRole?.(ctx.tx, ctx.organizationId, approver.role)) ?? [];
  if (!found && fromIdentity.length === 0) {
    throw new ApprovalRuleInvalid({ reason: `unknown role "${approver.role}"` });
  }
  const users = new Set(fromIdentity);
  if (found) {
    const atScope =
      approver.scope === 'document' && reach.covering.length > 0
        ? inArray(roleAssignment.scopeId, [...reach.covering])
        : undefined;
    const rows = await ctx.tx
      .selectDistinct({ userId: roleAssignment.userId })
      .from(roleAssignment)
      .where(
        and(
          eq(roleAssignment.organizationId, ctx.organizationId),
          eq(roleAssignment.roleId, found.id),
          isNotNull(roleAssignment.userId),
          atScope ? or(isNull(roleAssignment.scopeId), atScope) : isNull(roleAssignment.scopeId),
        ),
      );
    for (const r of rows) if (r.userId) users.add(r.userId);
  }
  const members: string[] = [];
  for (const user of [...users].sort()) if (await isMember(ctx, user)) members.push(user);
  return members;
}

async function resolveStep(
  ctx: ServiceContext,
  approvers: readonly Approver[],
  reach: Reach,
  excluded: ReadonlySet<string>,
): Promise<string[]> {
  const users = new Set<string>();
  for (const approver of approvers) {
    for (const user of await resolveApprover(ctx, approver, reach)) users.add(user);
  }
  return [...users].filter((u) => !excluded.has(u)).sort();
}

/** The member `userId` has handed approvals of this document to right now, if any. */
async function delegateOf(
  ctx: ServiceContext,
  userId: string,
  reach: Reach,
  now: Date,
): Promise<string | null> {
  const [row] = await ctx.tx
    .select({ toUserId: approvalDelegation.toUserId })
    .from(approvalDelegation)
    .where(
      and(
        eq(approvalDelegation.organizationId, ctx.organizationId),
        eq(approvalDelegation.fromUserId, userId),
        isNull(approvalDelegation.revokedAt),
        lte(approvalDelegation.startsAt, now),
        gt(approvalDelegation.endsAt, now),
        or(
          isNull(approvalDelegation.documentTypes),
          sql`${reach.documentType} = ANY(${approvalDelegation.documentTypes})`,
        ),
        reach.covering.length > 0
          ? or(
              isNull(approvalDelegation.scopeId),
              inArray(approvalDelegation.scopeId, [...reach.covering]),
            )
          : isNull(approvalDelegation.scopeId),
      ),
    )
    .orderBy(desc(approvalDelegation.createdAt))
    .limit(1);
  return row?.toUserId ?? null;
}

/** Users who may not approve at this stage: the request's exclusions and, at final sign-off, earlier approvers. */
async function excludedAt(
  ctx: ServiceContext,
  request: RequestRow,
  stage: Stage,
): Promise<Set<string>> {
  const excluded = new Set(request.excludedUsers);
  if (stage.finalSignOff) {
    const earlier = await ctx.tx
      .select({ userId: approvalTask.assigneeUserId })
      .from(approvalTask)
      .where(
        and(
          eq(approvalTask.organizationId, ctx.organizationId),
          eq(approvalTask.requestId, request.id),
          eq(approvalTask.status, 'approved'),
        ),
      );
    for (const r of earlier) excluded.add(r.userId);
  }
  return excluded;
}

async function insertTask(
  ctx: ServiceContext,
  request: RequestRow,
  values: {
    stage: number;
    step: number;
    assignee: string;
    delegatedFrom?: string | null;
    dueAt: Date | null;
    escalated?: boolean;
  },
): Promise<string> {
  const id = uuidv7();
  await ctx.tx.insert(approvalTask).values({
    id,
    organizationId: ctx.organizationId,
    requestId: request.id,
    stage: values.stage,
    step: values.step,
    assigneeUserId: values.assignee,
    delegatedFrom: values.delegatedFrom ?? null,
    dueAt: values.dueAt,
    escalated: values.escalated ?? false,
  });
  await action(ctx, request.id, 'taskAssigned', {
    taskId: id,
    stage: values.stage,
    data: {
      assignee: values.assignee,
      step: values.step,
      ...(values.delegatedFrom ? { delegatedFrom: values.delegatedFrom } : {}),
    },
  });
  await ctx.emit(approvalTaskAssigned, {
    requestId: request.id,
    taskId: id,
    assigneeUserId: values.assignee,
    stage: values.stage,
    step: values.step,
    dueAt: values.dueAt?.toISOString() ?? null,
  });
  return id;
}

/**
 * Turns a stage into tasks, applying delegations. At submission an empty step
 * fails the submission; later it falls back to the organization's owners.
 */
async function activateStage(
  ctx: ServiceContext,
  request: RequestRow,
  index: number,
  atSubmission: boolean,
): Promise<void> {
  const stage = snapshotOf(request).stages[index];
  if (!stage) throw new Error(`unreachable: stage ${String(index)} of request ${request.id}`);
  const reach = await reachOf(ctx, loadSubject(request.subject as StoredSubject));
  const excluded = await excludedAt(ctx, request, stage);
  const now = new Date();
  await ctx.tx
    .update(approvalRequest)
    .set({ currentStage: index })
    .where(eq(approvalRequest.id, request.id));
  await action(ctx, request.id, 'stageActivated', { stage: index });
  for (const [stepIndex, step] of stage.steps.entries()) {
    let users = await resolveStep(ctx, step.approvers, reach, excluded);
    if (users.length === 0) {
      if (atSubmission) throw new ApprovalNoApprover({ stage: index, step: stepIndex });
      const owners = (await identityOf(ctx).owners?.(ctx.tx, ctx.organizationId)) ?? [];
      users = owners.filter((u) => !excluded.has(u)).sort();
      if (users.length === 0) throw new ApprovalNoApprover({ stage: index, step: stepIndex });
      await action(ctx, request.id, 'fallbackToOwner', {
        stage: index,
        data: { step: stepIndex, owners: users },
      });
    }
    const dueAt =
      step.escalateAfterHours === undefined
        ? null
        : new Date(now.getTime() + step.escalateAfterHours * HOUR_MS);
    const assigned = new Set<string>();
    for (const user of users) {
      const delegate = await delegateOf(ctx, user, reach, now);
      const usable =
        delegate !== null && !excluded.has(delegate) && (await isMember(ctx, delegate));
      const assignee = usable ? delegate : user;
      if (assigned.has(assignee)) continue;
      assigned.add(assignee);
      await insertTask(ctx, request, {
        stage: index,
        step: stepIndex,
        assignee,
        delegatedFrom: usable ? user : null,
        dueAt,
      });
    }
  }
}

/** The active rule for a subject: highest priority first, effective on its posting date. */
export async function findRule(
  ctx: ServiceContext,
  evaluator: ConditionEvaluator,
  subject: SubmissionSubject,
): Promise<RuleRow | null> {
  const rules = await ctx.tx
    .select()
    .from(approvalRule)
    .where(
      and(
        eq(approvalRule.organizationId, ctx.organizationId),
        eq(approvalRule.documentType, subject.documentType),
        eq(approvalRule.active, true),
      ),
    )
    .orderBy(desc(approvalRule.priority));
  for (const rule of rules) {
    if (rule.effectiveFrom !== null && subject.postingDate < rule.effectiveFrom) continue;
    if (rule.effectiveTo !== null && subject.postingDate > rule.effectiveTo) continue;
    if (await evaluator.matches(rule.condition as Condition | null)) return rule;
  }
  return null;
}

/** The stages of a rule that apply to a subject. */
export async function activeStagesOf(
  evaluator: ConditionEvaluator,
  stages: readonly Stage[],
): Promise<number[]> {
  const active: number[] = [];
  for (const [i, stage] of stages.entries()) {
    if (await evaluator.matches(stage.when)) active.push(i);
  }
  return active;
}

export async function openRequestFor(
  ctx: ServiceContext,
  documentType: string | readonly string[],
  documentId: string,
  lock = false,
): Promise<RequestRow | null> {
  const types = typeof documentType === 'string' ? [documentType] : [...documentType];
  if (types.length === 0) return null;
  const q = ctx.tx
    .select()
    .from(approvalRequest)
    .where(
      and(
        eq(approvalRequest.organizationId, ctx.organizationId),
        inArray(approvalRequest.documentType, types),
        eq(approvalRequest.documentId, documentId),
        eq(approvalRequest.status, 'open'),
      ),
    );
  const [row] = lock ? await q.for('update') : await q;
  return row ?? null;
}

/**
 * The approval check's work: no rule (or no stage that applies) proceeds with
 * nothing recorded; otherwise a request opens and the document is held.
 */
export async function openRequest(
  ctx: ServiceContext,
  stored: StoredSubject,
): Promise<{ held: false } | { held: true; requestId: string }> {
  const existing = await openRequestFor(ctx, stored.documentType, stored.documentId);
  if (existing) return { held: true, requestId: existing.id };
  const subject = loadSubject(stored);
  const evaluator = new ConditionEvaluator(ctx, subject);
  const rule = await findRule(ctx, evaluator, subject);
  if (!rule) return { held: false };
  const stages = rule.stages as Stage[];
  const activeStages = await activeStagesOf(evaluator, stages);
  const first = activeStages[0];
  if (first === undefined) return { held: false };
  const excluded = rule.allowSelfApproval
    ? []
    : [
        ...new Set(
          [userIdOf(ctx.actor), userIdOf(subject.createdBy)].filter((u): u is string => !!u),
        ),
      ];
  const snapshot: RuleSnapshot = {
    id: rule.id,
    name: rule.name,
    priority: rule.priority,
    condition: (rule.condition as Condition | null) ?? null,
    stages,
    allowSelfApproval: rule.allowSelfApproval,
    activeStages,
  };
  const [request] = await ctx.tx
    .insert(approvalRequest)
    .values({
      id: uuidv7(),
      organizationId: ctx.organizationId,
      documentType: stored.documentType,
      documentId: stored.documentId,
      ruleId: rule.id,
      ruleSnapshot: snapshot,
      subject: stored,
      requestedBy: ctx.actor,
      excludedUsers: excluded,
      currentStage: first,
    })
    .returning();
  if (!request) throw new Error('unreachable: insert returned no row');
  await action(ctx, request.id, 'submit', { data: { ruleId: rule.id, activeStages } });
  // Every stage must be able to complete before the document is held.
  const reach = await reachOf(ctx, subject);
  const excludedSet = new Set(excluded);
  for (const index of activeStages) {
    for (const [stepIndex, step] of (stages[index]?.steps ?? []).entries()) {
      if ((await resolveStep(ctx, step.approvers, reach, excludedSet)).length === 0) {
        throw new ApprovalNoApprover({ stage: index, step: stepIndex });
      }
    }
  }
  await activateStage(ctx, request, first, true);
  await ctx.emit(approvalRequested, {
    requestId: request.id,
    documentType: request.documentType,
    documentId: request.documentId,
    ruleId: rule.id,
  });
  return { held: true, requestId: request.id };
}

/** Ends a request, closes its open tasks and, unless the owner cancelled it, resumes the document. */
export async function finish(
  ctx: ServiceContext,
  request: RequestRow,
  outcome: 'approved' | 'rejected' | 'cancelled',
  options: { reason?: string | null; descriptors: Descriptors; resume: boolean },
): Promise<void> {
  await ctx.tx
    .update(approvalRequest)
    .set({ status: outcome, decidedAt: new Date() })
    .where(eq(approvalRequest.id, request.id));
  await ctx.tx
    .update(approvalTask)
    .set({ status: 'cancelled', decidedAt: new Date() })
    .where(
      and(
        eq(approvalTask.organizationId, ctx.organizationId),
        eq(approvalTask.requestId, request.id),
        eq(approvalTask.status, 'open'),
      ),
    );
  await action(ctx, request.id, outcome, { comment: options.reason ?? null });
  await ctx.emit(approvalDecided, {
    requestId: request.id,
    documentType: request.documentType,
    documentId: request.documentId,
    outcome,
  });
  if (!options.resume) return;
  const descriptor = options.descriptors.get(request.documentType);
  if (!descriptor) return;
  // The request is closed first, so the family's own resume service passes the pending guard.
  await descriptor.resume(ctx, {
    documentType: request.documentType,
    documentId: request.documentId,
    outcome: outcome === 'approved' ? 'approved' : 'rejected',
    ...(options.reason ? { reason: options.reason } : {}),
  });
}

/** Locks a request; refuses one of another organization or one that has ended. */
export async function lockOpenRequest(ctx: ServiceContext, requestId: string): Promise<RequestRow> {
  const [request] = await ctx.tx
    .select()
    .from(approvalRequest)
    .where(
      and(
        eq(approvalRequest.organizationId, ctx.organizationId),
        eq(approvalRequest.id, requestId),
      ),
    )
    .for('update');
  if (!request) throw new ApprovalNotFound({ id: requestId });
  if (request.status !== 'open') {
    throw new ApprovalRequestClosed({ requestId, status: request.status });
  }
  return request;
}

/** Loads a task and locks its request, in that order for every writer (no deadlocks). */
export async function lockTask(
  ctx: ServiceContext,
  taskId: string,
): Promise<{ request: RequestRow; task: TaskRow }> {
  const [found] = await ctx.tx
    .select({ requestId: approvalTask.requestId })
    .from(approvalTask)
    .where(and(eq(approvalTask.organizationId, ctx.organizationId), eq(approvalTask.id, taskId)));
  if (!found) throw new ApprovalNotFound({ id: taskId });
  const request = await lockOpenRequest(ctx, found.requestId);
  const [task] = await ctx.tx.select().from(approvalTask).where(eq(approvalTask.id, taskId));
  if (!task) throw new ApprovalNotFound({ id: taskId });
  if (task.status !== 'open') throw new ApprovalTaskClosed({ taskId, status: task.status });
  return { request, task };
}

/** True when every step of the stage has what its mode needs. */
async function stageComplete(
  ctx: ServiceContext,
  request: RequestRow,
  index: number,
): Promise<boolean> {
  const stage = snapshotOf(request).stages[index];
  if (!stage) return true;
  const tasks = await ctx.tx
    .select({ step: approvalTask.step, status: approvalTask.status })
    .from(approvalTask)
    .where(
      and(
        eq(approvalTask.organizationId, ctx.organizationId),
        eq(approvalTask.requestId, request.id),
        eq(approvalTask.stage, index),
      ),
    );
  return stage.steps.every((step, stepIndex) => {
    const live = tasks.filter(
      (t) =>
        t.step === stepIndex &&
        t.status !== 'escalated' &&
        t.status !== 'reassigned' &&
        t.status !== 'cancelled',
    );
    return step.mode === 'anyOf'
      ? live.some((t) => t.status === 'approved')
      : live.length > 0 && live.every((t) => t.status === 'approved');
  });
}

/** `decideApproval`. */
export async function decide(
  ctx: ServiceContext,
  input: { taskId: string; decision: 'approve' | 'reject'; comment?: string | undefined },
  descriptors: Descriptors,
): Promise<RequestRow> {
  const { request, task } = await lockTask(ctx, input.taskId);
  const me = userIdOf(ctx.actor);
  if (
    me === null ||
    me !== task.assigneeUserId ||
    request.excludedUsers.includes(me) ||
    !(await isMember(ctx, me))
  ) {
    throw new ApprovalNotAssignee({ taskId: task.id });
  }
  const comment = input.comment ?? null;
  const decided = input.decision === 'approve' ? 'approved' : 'rejected';
  await ctx.tx
    .update(approvalTask)
    .set({ status: decided, comment, decidedAt: new Date() })
    .where(eq(approvalTask.id, task.id));
  await action(ctx, request.id, input.decision, { taskId: task.id, stage: task.stage, comment });
  if (decided === 'rejected') {
    await finish(ctx, request, 'rejected', {
      reason: comment ?? 'Rejected in approval',
      descriptors,
      resume: true,
    });
  } else {
    const step = snapshotOf(request).stages[task.stage]?.steps[task.step];
    if (step?.mode === 'anyOf') {
      await ctx.tx
        .update(approvalTask)
        .set({ status: 'skipped', decidedAt: new Date() })
        .where(
          and(
            eq(approvalTask.organizationId, ctx.organizationId),
            eq(approvalTask.requestId, request.id),
            eq(approvalTask.stage, task.stage),
            eq(approvalTask.step, task.step),
            eq(approvalTask.status, 'open'),
          ),
        );
    }
    if (await stageComplete(ctx, request, task.stage)) {
      const next = snapshotOf(request).activeStages.find((i) => i > task.stage);
      if (next === undefined) {
        await finish(ctx, request, 'approved', { descriptors, resume: true });
      } else {
        await activateStage(ctx, request, next, false);
      }
    }
  }
  const [after] = await ctx.tx
    .select()
    .from(approvalRequest)
    .where(eq(approvalRequest.id, request.id));
  if (!after) throw new Error('unreachable: the request was locked');
  return after;
}

/** Whether `userId` may take a task of this request at this stage (self-approval, final sign-off). */
export async function mayTake(
  ctx: ServiceContext,
  request: RequestRow,
  stageIndex: number,
  userId: string,
): Promise<boolean> {
  const stage = snapshotOf(request).stages[stageIndex];
  if (!stage) return false;
  return !(await excludedAt(ctx, request, stage)).has(userId) && (await isMember(ctx, userId));
}

/** `reassignApprovalTask`. */
export async function reassign(
  ctx: ServiceContext,
  input: { taskId: string; toUserId: string; comment?: string | undefined },
  canManage: boolean,
): Promise<string> {
  const { request, task } = await lockTask(ctx, input.taskId);
  if (userIdOf(ctx.actor) !== task.assigneeUserId && !canManage) {
    throw new ApprovalNotAssignee({ taskId: task.id });
  }
  if (input.toUserId === task.assigneeUserId) {
    throw new Conflict({ reason: 'the task is already assigned to that user' });
  }
  if (!(await mayTake(ctx, request, task.stage, input.toUserId))) {
    throw new ApprovalRuleInvalid({
      reason: `user "${input.toUserId}" may not approve this request at this stage`,
    });
  }
  const [taken] = await ctx.tx
    .select({ id: approvalTask.id })
    .from(approvalTask)
    .where(
      and(
        eq(approvalTask.requestId, request.id),
        eq(approvalTask.stage, task.stage),
        eq(approvalTask.step, task.step),
        eq(approvalTask.assigneeUserId, input.toUserId),
        eq(approvalTask.status, 'open'),
      ),
    );
  if (taken) throw new Conflict({ reason: 'that user already has a task in this step' });
  await ctx.tx
    .update(approvalTask)
    .set({ status: 'reassigned', comment: input.comment ?? null, decidedAt: new Date() })
    .where(eq(approvalTask.id, task.id));
  await action(ctx, request.id, 'reassign', {
    taskId: task.id,
    stage: task.stage,
    comment: input.comment ?? null,
    data: { from: task.assigneeUserId, to: input.toUserId },
  });
  return insertTask(ctx, request, {
    stage: task.stage,
    step: task.step,
    assignee: input.toUserId,
    dueAt: task.dueAt,
    escalated: task.escalated,
  });
}

/**
 * `escalateApprovals`: overdue tasks go to their escalation target once;
 * without one (or after it), one overdue event per task. Idempotent for the same `asOf`.
 */
export async function escalate(
  ctx: ServiceContext,
  asOf: Date,
): Promise<{ escalated: number; overdue: number }> {
  const due = await ctx.tx
    .select({ id: approvalTask.id })
    .from(approvalTask)
    .innerJoin(approvalRequest, eq(approvalRequest.id, approvalTask.requestId))
    .where(
      and(
        eq(approvalTask.organizationId, ctx.organizationId),
        eq(approvalTask.status, 'open'),
        lte(approvalTask.dueAt, asOf),
        isNull(approvalTask.overdueNotifiedAt),
        eq(approvalRequest.status, 'open'),
      ),
    )
    .orderBy(approvalTask.dueAt, approvalTask.id);
  let escalated = 0;
  let overdue = 0;
  for (const { id } of due) {
    const { request, task } = await lockTask(ctx, id);
    const step = snapshotOf(request).stages[task.stage]?.steps[task.step];
    let targets: string[] = [];
    if (step?.escalateTo && !task.escalated) {
      const stage = snapshotOf(request).stages[task.stage];
      const excluded = stage ? await excludedAt(ctx, request, stage) : new Set<string>();
      excluded.add(task.assigneeUserId);
      const reach = await reachOf(ctx, loadSubject(request.subject as StoredSubject));
      targets = await resolveStep(ctx, [step.escalateTo], reach, excluded);
    }
    if (targets.length > 0) {
      await ctx.tx
        .update(approvalTask)
        .set({ status: 'escalated', decidedAt: new Date() })
        .where(eq(approvalTask.id, task.id));
      await action(ctx, request.id, 'escalate', {
        taskId: task.id,
        stage: task.stage,
        data: { from: task.assigneeUserId, to: targets },
      });
      for (const user of targets) {
        await insertTask(ctx, request, {
          stage: task.stage,
          step: task.step,
          assignee: user,
          dueAt: null,
          escalated: true,
        });
      }
      escalated += 1;
    } else {
      await ctx.tx
        .update(approvalTask)
        .set({ overdueNotifiedAt: new Date() })
        .where(eq(approvalTask.id, task.id));
      await action(ctx, request.id, 'overdue', { taskId: task.id, stage: task.stage });
      await ctx.emit(approvalOverdue, {
        requestId: request.id,
        taskId: task.id,
        assigneeUserId: task.assigneeUserId,
        dueAt: (task.dueAt ?? asOf).toISOString(),
      });
      overdue += 1;
    }
  }
  return { escalated, overdue };
}

export { action as recordAction };
