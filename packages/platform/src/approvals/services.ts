// SPDX-License-Identifier: MIT
import {
  Conflict,
  dateInput,
  defineService,
  Forbidden,
  integerInput,
  uuidv7,
} from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  approvalHistory,
  approvalDelegation,
  approvalRequest,
  approvalRule,
  approvalTask,
  role,
  scope,
  APPROVAL_REQUEST_STATUSES,
  APPROVAL_TASK_STATUSES,
} from '../schema.js';
import { ConditionEvaluator, validateCondition } from './conditions.js';
import {
  activeStagesOf,
  coveringScopes,
  decide,
  escalate,
  finish,
  findRule,
  identityOf,
  lockOpenRequest,
  openRequest,
  reassign,
  recordAction,
  resolveApprover,
  snapshotOf,
  userIdOf,
} from './engine.js';
import type { Descriptors, RequestRow } from './engine.js';
import {
  ApprovalNotFound,
  ApprovalRuleInvalid,
  ConditionSchema,
  RuleFields,
  StageSchema,
  StoredSubject,
} from './model.js';
import type { Condition, Stage } from './model.js';

const Id = z.uuid();
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const UserId = z.string().min(1).max(200);
const Comment = z.string().max(2000);

export const ApprovalRuleOutput = z.object({
  id: z.string(),
  documentType: z.string(),
  name: z.string(),
  priority: z.number().int(),
  condition: ConditionSchema.nullable(),
  stages: z.array(StageSchema),
  allowSelfApproval: z.boolean(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  rowVersion: z.number().int(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type ApprovalRule = z.output<typeof ApprovalRuleOutput>;

export const ApprovalTaskOutput = z.object({
  id: z.string(),
  requestId: z.string(),
  stage: z.number().int(),
  step: z.number().int(),
  assigneeUserId: z.string(),
  delegatedFrom: z.string().nullable(),
  status: z.enum(APPROVAL_TASK_STATUSES),
  dueAt: z.date().nullable(),
  escalated: z.boolean(),
  comment: z.string().nullable(),
  createdAt: z.date(),
  decidedAt: z.date().nullable(),
});

export const ApprovalHistoryOutput = z.object({
  id: z.string(),
  taskId: z.string().nullable(),
  kind: z.string(),
  actor: z.unknown(),
  stage: z.number().int().nullable(),
  comment: z.string().nullable(),
  data: z.unknown(),
  createdAt: z.date(),
});

export const ApprovalRequestOutput = z.object({
  id: z.string(),
  documentType: z.string(),
  documentId: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  status: z.enum(APPROVAL_REQUEST_STATUSES),
  currentStage: z.number().int(),
  activeStages: z.array(z.number().int()),
  subject: StoredSubject,
  requestedBy: z.unknown(),
  createdAt: z.date(),
  decidedAt: z.date().nullable(),
});
export type ApprovalRequest = z.output<typeof ApprovalRequestOutput>;

export const ApprovalRequestDetail = ApprovalRequestOutput.extend({
  tasks: z.array(ApprovalTaskOutput),
  history: z.array(ApprovalHistoryOutput),
});

export const MyApprovalTaskOutput = ApprovalTaskOutput.extend({
  documentType: z.string(),
  documentId: z.string(),
  number: z.string().nullable(),
});

export const ApprovalDelegationOutput = z.object({
  id: z.string(),
  fromUserId: z.string(),
  toUserId: z.string(),
  startsAt: z.date(),
  endsAt: z.date(),
  documentTypes: z.array(z.string()).nullable(),
  scopeId: z.string().nullable(),
  revokedAt: z.date().nullable(),
  createdAt: z.date(),
});

function presentRequest(row: RequestRow): ApprovalRequest {
  const snapshot = snapshotOf(row);
  return {
    id: row.id,
    documentType: row.documentType,
    documentId: row.documentId,
    ruleId: row.ruleId,
    ruleName: snapshot.name,
    status: row.status,
    currentStage: row.currentStage,
    activeStages: [...snapshot.activeStages],
    subject: StoredSubject.parse(row.subject),
    requestedBy: row.requestedBy,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
  };
}

function presentDelegation(row: typeof approvalDelegation.$inferSelect) {
  return {
    id: row.id,
    fromUserId: row.fromUserId,
    toUserId: row.toUserId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    documentTypes: row.documentTypes,
    scopeId: row.scopeId,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

function presentRule(row: typeof approvalRule.$inferSelect): ApprovalRule {
  return {
    ...row,
    condition: (row.condition as Condition | null) ?? null,
    stages: row.stages as Stage[],
  };
}

async function requestById(ctx: ServiceContext, requestId: string): Promise<RequestRow> {
  const [row] = await ctx.tx
    .select()
    .from(approvalRequest)
    .where(
      and(
        eq(approvalRequest.organizationId, ctx.organizationId),
        eq(approvalRequest.id, requestId),
      ),
    );
  if (!row) throw new ApprovalNotFound({ id: requestId });
  return row;
}

/** The requester, anyone with a task on it (or who delegated one), or a reader of all requests. */
async function mayRead(ctx: ServiceContext, request: RequestRow): Promise<boolean> {
  const me = userIdOf(ctx.actor);
  if (me !== null && userIdOf(request.requestedBy) === me) return true;
  if (me !== null) {
    const [mine] = await ctx.tx
      .select({ id: approvalTask.id })
      .from(approvalTask)
      .where(
        and(
          eq(approvalTask.organizationId, ctx.organizationId),
          eq(approvalTask.requestId, request.id),
          or(eq(approvalTask.assigneeUserId, me), eq(approvalTask.delegatedFrom, me)),
        ),
      )
      .limit(1);
    if (mine) return true;
  }
  return ctx.can('platform.approval.read');
}

/** Checks a rule against the configured families, the roles, the members and the predicates. */
async function validateRule(
  ctx: ServiceContext,
  descriptors: Descriptors,
  rule: RuleFields,
): Promise<void> {
  if (!descriptors.has(rule.documentType)) {
    throw new ApprovalRuleInvalid({
      reason: `"${rule.documentType}" is not a document type under approval (platform({ approvals }))`,
    });
  }
  if (rule.effectiveFrom && rule.effectiveTo && rule.effectiveFrom > rule.effectiveTo) {
    throw new ApprovalRuleInvalid({ reason: 'effectiveFrom is after effectiveTo' });
  }
  if (rule.condition) validateCondition(ctx, rule.condition);
  const identity = identityOf(ctx);
  for (const [i, stage] of rule.stages.entries()) {
    if (stage.finalSignOff && i !== rule.stages.length - 1) {
      throw new ApprovalRuleInvalid({ reason: 'only the last stage may be the final sign-off' });
    }
    if (stage.when) validateCondition(ctx, stage.when);
    for (const step of stage.steps) {
      for (const approver of [...step.approvers, ...(step.escalateTo ? [step.escalateTo] : [])]) {
        if ('user' in approver) {
          const m = await identity.membership(ctx.tx, ctx.organizationId, approver.user);
          if (!m.member) {
            throw new ApprovalRuleInvalid({ reason: `user "${approver.user}" is not a member` });
          }
          continue;
        }
        const [known] = await ctx.tx
          .select({ id: role.id })
          .from(role)
          .where(and(eq(role.organizationId, ctx.organizationId), eq(role.key, approver.role)));
        const viaIdentity =
          known ??
          (await identity.membersWithRole?.(ctx.tx, ctx.organizationId, approver.role))?.length;
        if (!viaIdentity) {
          throw new ApprovalRuleInvalid({ reason: `unknown role "${approver.role}"` });
        }
      }
    }
  }
}

async function priorityFree(
  ctx: ServiceContext,
  documentType: string,
  priority: number,
  except?: string,
): Promise<void> {
  const [clash] = await ctx.tx
    .select({ id: approvalRule.id })
    .from(approvalRule)
    .where(
      and(
        eq(approvalRule.organizationId, ctx.organizationId),
        eq(approvalRule.documentType, documentType),
        eq(approvalRule.priority, priority),
        eq(approvalRule.active, true),
      ),
    );
  if (clash && clash.id !== except) {
    throw new Conflict({ reason: `another active rule has priority ${String(priority)}` });
  }
}

/** The approvals engine's services. */
export function approvalServices(descriptors: Descriptors) {
  return {
    /** Called by the approval check inside a submission; refused as an entry call. */
    openApprovalRequest: defineService({
      input: StoredSubject,
      output: z.object({ held: z.boolean(), requestId: z.string().nullable() }),
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        if (!ctx.internal) {
          throw new Forbidden({ permission: 'platform.approval.self', service: ctx.service });
        }
        const result = await openRequest(ctx, input);
        return result.held
          ? { held: true, requestId: result.requestId }
          : { held: false, requestId: null };
      },
    }),

    createApprovalRule: defineService({
      input: RuleFields,
      output: ApprovalRuleOutput,
      permission: 'platform.approval.configure',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        await validateRule(ctx, descriptors, input);
        await priorityFree(ctx, input.documentType, input.priority);
        const [row] = await ctx.tx
          .insert(approvalRule)
          .values({
            id: uuidv7(),
            organizationId: ctx.organizationId,
            documentType: input.documentType,
            name: input.name,
            priority: input.priority,
            condition: input.condition ?? null,
            stages: input.stages,
            allowSelfApproval: input.allowSelfApproval ?? false,
            effectiveFrom: input.effectiveFrom ?? null,
            effectiveTo: input.effectiveTo ?? null,
            createdBy: ctx.actor,
          })
          .returning();
        if (!row) throw new Error('unreachable: insert returned no row');
        await ctx.audit({
          action: 'platform.approval.rule.created',
          entity: { type: 'platform.approvalRule', id: row.id },
          data: { documentType: row.documentType, priority: row.priority },
        });
        return presentRule(row);
      },
    }),

    updateApprovalRule: defineService({
      input: RuleFields.extend({ id: Id, rowVersion: z.int().positive() }),
      output: ApprovalRuleOutput,
      permission: 'platform.approval.configure',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        await validateRule(ctx, descriptors, input);
        const [current] = await ctx.tx
          .select()
          .from(approvalRule)
          .where(
            and(eq(approvalRule.organizationId, ctx.organizationId), eq(approvalRule.id, input.id)),
          )
          .for('update');
        if (!current) throw new ApprovalNotFound({ id: input.id });
        if (current.rowVersion !== input.rowVersion) {
          throw new Conflict({ reason: 'the rule was changed by someone else; reload it' });
        }
        if (current.active) await priorityFree(ctx, input.documentType, input.priority, input.id);
        const [row] = await ctx.tx
          .update(approvalRule)
          .set({
            documentType: input.documentType,
            name: input.name,
            priority: input.priority,
            condition: input.condition ?? null,
            stages: input.stages,
            allowSelfApproval: input.allowSelfApproval ?? false,
            effectiveFrom: input.effectiveFrom ?? null,
            effectiveTo: input.effectiveTo ?? null,
            rowVersion: current.rowVersion + 1,
            updatedAt: new Date(),
          })
          .where(eq(approvalRule.id, input.id))
          .returning();
        if (!row) throw new Error('unreachable: the rule was locked');
        await ctx.audit({
          action: 'platform.approval.rule.updated',
          entity: { type: 'platform.approvalRule', id: row.id },
          data: { rowVersion: row.rowVersion },
        });
        return presentRule(row);
      },
    }),

    deactivateApprovalRule: defineService({
      input: z.object({ id: Id }),
      output: ApprovalRuleOutput,
      permission: 'platform.approval.configure',
      kind: 'mutation',
      organizationWide: true,
      async handler(input, ctx) {
        const [row] = await ctx.tx
          .update(approvalRule)
          .set({
            active: false,
            rowVersion: sql`${approvalRule.rowVersion} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(eq(approvalRule.organizationId, ctx.organizationId), eq(approvalRule.id, input.id)),
          )
          .returning();
        if (!row) throw new ApprovalNotFound({ id: input.id });
        await ctx.audit({
          action: 'platform.approval.rule.deactivated',
          entity: { type: 'platform.approvalRule', id: row.id },
        });
        return presentRule(row);
      },
    }),

    listApprovalRules: defineService({
      input: z.object({
        documentType: z.string().optional(),
        includeInactive: z.boolean().optional(),
      }),
      output: z.array(ApprovalRuleOutput),
      permission: 'platform.approval.configure',
      kind: 'query',
      organizationWide: true,
      async handler(input, ctx) {
        const rows = await ctx.tx
          .select()
          .from(approvalRule)
          .where(
            and(
              eq(approvalRule.organizationId, ctx.organizationId),
              input.documentType ? eq(approvalRule.documentType, input.documentType) : undefined,
              input.includeInactive ? undefined : eq(approvalRule.active, true),
            ),
          )
          .orderBy(approvalRule.documentType, desc(approvalRule.priority));
        return rows.map(presentRule);
      },
    }),

    previewApprovalRule: defineService({
      input: z.object({
        documentType: z.string(),
        amount: integerInput(),
        currency: z.string(),
        functionalAmount: integerInput().optional(),
        partyId: z.string().optional(),
        dimensions: z.record(z.string(), z.string()).optional(),
        postingDate: IsoDate.optional(),
        requestedBy: UserId.optional(),
      }),
      output: z.object({
        ruleId: z.string().nullable(),
        ruleName: z.string().nullable(),
        stages: z.array(
          z.object({
            stage: z.number().int(),
            name: z.string().nullable(),
            skipped: z.boolean(),
            steps: z.array(
              z.object({
                step: z.number().int(),
                mode: z.enum(['anyOf', 'allOf']),
                users: z.array(z.string()),
              }),
            ),
          }),
        ),
      }),
      permission: 'platform.approval.configure',
      kind: 'query',
      organizationWide: true,
      async handler(input, ctx) {
        const subject = {
          documentType: input.documentType,
          documentId: 'preview',
          number: null,
          amount: input.amount,
          currency: input.currency,
          ...(input.functionalAmount === undefined
            ? {}
            : { functionalAmount: input.functionalAmount }),
          ...(input.partyId === undefined ? {} : { partyId: input.partyId }),
          dimensions: input.dimensions ?? {},
          postingDate: input.postingDate ?? new Date().toISOString().slice(0, 10),
          createdBy: null,
        };
        const evaluator = new ConditionEvaluator(ctx, subject);
        const rule = await findRule(ctx, evaluator, subject);
        if (!rule) return { ruleId: null, ruleName: null, stages: [] };
        const stages = rule.stages as Stage[];
        const active = await activeStagesOf(evaluator, stages);
        const excluded =
          input.requestedBy && !rule.allowSelfApproval ? new Set([input.requestedBy]) : new Set();
        const covering = await coveringScopes(ctx, await evaluator.subjectScopes());
        const reach = { documentType: input.documentType, covering };
        const out = [];
        for (const [i, stage] of stages.entries()) {
          const steps = [];
          for (const [j, step] of stage.steps.entries()) {
            const users = new Set<string>();
            for (const approver of step.approvers) {
              for (const u of await resolveApprover(ctx, approver, reach)) users.add(u);
            }
            steps.push({
              step: j,
              mode: step.mode,
              users: [...users].filter((u) => !excluded.has(u)).sort(),
            });
          }
          out.push({ stage: i, name: stage.name ?? null, skipped: !active.includes(i), steps });
        }
        return { ruleId: rule.id, ruleName: rule.name, stages: out };
      },
    }),

    decideApproval: defineService({
      input: z.object({
        taskId: Id,
        decision: z.enum(['approve', 'reject']),
        comment: Comment.optional(),
      }),
      output: ApprovalRequestOutput,
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        return presentRequest(await decide(ctx, input, descriptors));
      },
    }),

    reassignApprovalTask: defineService({
      input: z.object({ taskId: Id, toUserId: UserId, comment: Comment.optional() }),
      output: z.object({ taskId: z.string() }),
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        const canManage = await ctx.can('platform.approval.manage');
        return { taskId: await reassign(ctx, input, canManage) };
      },
    }),

    cancelApprovalRequest: defineService({
      input: z.object({ requestId: Id, reason: Comment.optional() }),
      output: ApprovalRequestOutput,
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        const request = await lockOpenRequest(ctx, input.requestId);
        const me = userIdOf(ctx.actor);
        const mine = me !== null && userIdOf(request.requestedBy) === me;
        if (!mine && !(await ctx.can('platform.approval.manage'))) {
          throw new Forbidden({ permission: 'platform.approval.manage', service: ctx.service });
        }
        await finish(ctx, request, 'cancelled', {
          reason: input.reason ?? 'Approval request cancelled',
          descriptors,
          resume: true,
        });
        return presentRequest(await requestById(ctx, request.id));
      },
    }),

    commentOnApproval: defineService({
      input: z.object({ requestId: Id, comment: Comment.min(1) }),
      output: z.null(),
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        const request = await requestById(ctx, input.requestId);
        if (!(await mayRead(ctx, request))) throw new ApprovalNotFound({ id: input.requestId });
        await recordAction(ctx, request.id, 'comment', { comment: input.comment });
        return null;
      },
    }),

    getApprovalRequest: defineService({
      input: z.union([
        z.object({ requestId: Id }),
        z.object({ documentType: z.string(), documentId: z.string() }),
      ]),
      output: ApprovalRequestDetail,
      permission: 'platform.approval.self',
      kind: 'query',
      async handler(input, ctx) {
        let request: RequestRow;
        if ('requestId' in input) {
          request = await requestById(ctx, input.requestId);
        } else {
          const [latest] = await ctx.tx
            .select()
            .from(approvalRequest)
            .where(
              and(
                eq(approvalRequest.organizationId, ctx.organizationId),
                eq(approvalRequest.documentType, input.documentType),
                eq(approvalRequest.documentId, input.documentId),
              ),
            )
            .orderBy(desc(approvalRequest.createdAt), desc(approvalRequest.id))
            .limit(1);
          if (!latest) throw new ApprovalNotFound({ id: input.documentId });
          request = latest;
        }
        if (!(await mayRead(ctx, request))) throw new ApprovalNotFound({ id: request.id });
        const tasks = await ctx.tx
          .select()
          .from(approvalTask)
          .where(
            and(
              eq(approvalTask.organizationId, ctx.organizationId),
              eq(approvalTask.requestId, request.id),
            ),
          )
          .orderBy(approvalTask.stage, approvalTask.step, approvalTask.id);
        const history = await ctx.tx
          .select()
          .from(approvalHistory)
          .where(
            and(
              eq(approvalHistory.organizationId, ctx.organizationId),
              eq(approvalHistory.requestId, request.id),
            ),
          )
          .orderBy(approvalHistory.id);
        return { ...presentRequest(request), tasks, history };
      },
    }),

    listMyApprovalTasks: defineService({
      input: z.object({ status: z.enum(APPROVAL_TASK_STATUSES).optional() }),
      output: z.array(MyApprovalTaskOutput),
      permission: 'platform.approval.self',
      kind: 'query',
      async handler(input, ctx) {
        const me = userIdOf(ctx.actor);
        if (me === null) return [];
        const rows = await ctx.tx
          .select({ task: approvalTask, request: approvalRequest })
          .from(approvalTask)
          .innerJoin(approvalRequest, eq(approvalRequest.id, approvalTask.requestId))
          .where(
            and(
              eq(approvalTask.organizationId, ctx.organizationId),
              eq(approvalTask.assigneeUserId, me),
              eq(approvalTask.status, input.status ?? 'open'),
            ),
          )
          .orderBy(approvalTask.createdAt, approvalTask.id)
          .limit(500);
        return rows.map(({ task, request }) => ({
          ...task,
          documentType: request.documentType,
          documentId: request.documentId,
          number: StoredSubject.parse(request.subject).number,
        }));
      },
    }),

    listApprovalRequests: defineService({
      input: z.object({
        documentType: z.string().optional(),
        status: z.enum(APPROVAL_REQUEST_STATUSES).optional(),
        limit: z.int().min(1).max(500).optional(),
      }),
      output: z.array(ApprovalRequestOutput),
      permission: 'platform.approval.read',
      kind: 'query',
      organizationWide: true,
      async handler(input, ctx) {
        const rows = await ctx.tx
          .select()
          .from(approvalRequest)
          .where(
            and(
              eq(approvalRequest.organizationId, ctx.organizationId),
              input.documentType ? eq(approvalRequest.documentType, input.documentType) : undefined,
              input.status ? eq(approvalRequest.status, input.status) : undefined,
            ),
          )
          .orderBy(desc(approvalRequest.createdAt), desc(approvalRequest.id))
          .limit(input.limit ?? 100);
        return rows.map(presentRequest);
      },
    }),

    createApprovalDelegation: defineService({
      input: z.object({
        toUserId: UserId,
        startsAt: dateInput(),
        endsAt: dateInput(),
        documentTypes: z.array(z.string()).min(1).max(50).optional(),
        scopeId: Id.optional(),
        /** Someone else's delegation: needs `platform.approval.manage`. */
        fromUserId: UserId.optional(),
      }),
      output: ApprovalDelegationOutput,
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        const me = userIdOf(ctx.actor);
        const from = input.fromUserId ?? me;
        if (from === null) {
          throw new ApprovalRuleInvalid({ reason: 'name fromUserId: the caller is not a user' });
        }
        if (from !== me && !(await ctx.can('platform.approval.manage'))) {
          throw new Forbidden({ permission: 'platform.approval.manage', service: ctx.service });
        }
        if (from === input.toUserId) {
          throw new ApprovalRuleInvalid({ reason: 'a user cannot delegate to themselves' });
        }
        if (input.startsAt >= input.endsAt) {
          throw new ApprovalRuleInvalid({ reason: 'startsAt must be before endsAt' });
        }
        const identity = identityOf(ctx);
        for (const user of [from, input.toUserId]) {
          if (!(await identity.membership(ctx.tx, ctx.organizationId, user)).member) {
            throw new ApprovalRuleInvalid({ reason: `user "${user}" is not a member` });
          }
        }
        if (input.scopeId) {
          const [found] = await ctx.tx
            .select({ id: scope.id })
            .from(scope)
            .where(and(eq(scope.organizationId, ctx.organizationId), eq(scope.id, input.scopeId)));
          if (!found) throw new ApprovalRuleInvalid({ reason: 'unknown scope' });
        }
        const [row] = await ctx.tx
          .insert(approvalDelegation)
          .values({
            id: uuidv7(),
            organizationId: ctx.organizationId,
            fromUserId: from,
            toUserId: input.toUserId,
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            documentTypes: input.documentTypes ?? null,
            scopeId: input.scopeId ?? null,
            createdBy: ctx.actor,
          })
          .returning();
        if (!row) throw new Error('unreachable: insert returned no row');
        await ctx.audit({
          action: 'platform.approval.delegation.created',
          entity: { type: 'platform.approvalDelegation', id: row.id },
          data: { from, to: input.toUserId },
        });
        return presentDelegation(row);
      },
    }),

    revokeApprovalDelegation: defineService({
      input: z.object({ id: Id }),
      output: ApprovalDelegationOutput,
      permission: 'platform.approval.self',
      kind: 'mutation',
      async handler(input, ctx) {
        const [current] = await ctx.tx
          .select()
          .from(approvalDelegation)
          .where(
            and(
              eq(approvalDelegation.organizationId, ctx.organizationId),
              eq(approvalDelegation.id, input.id),
            ),
          )
          .for('update');
        if (!current) throw new ApprovalNotFound({ id: input.id });
        if (
          current.fromUserId !== userIdOf(ctx.actor) &&
          !(await ctx.can('platform.approval.manage'))
        ) {
          throw new Forbidden({ permission: 'platform.approval.manage', service: ctx.service });
        }
        const [row] = await ctx.tx
          .update(approvalDelegation)
          .set({ revokedAt: current.revokedAt ?? new Date() })
          .where(eq(approvalDelegation.id, input.id))
          .returning();
        if (!row) throw new Error('unreachable: the delegation was locked');
        return presentDelegation(row);
      },
    }),

    listApprovalDelegations: defineService({
      input: z.object({ userId: UserId.optional(), includeRevoked: z.boolean().optional() }),
      output: z.array(ApprovalDelegationOutput),
      permission: 'platform.approval.self',
      kind: 'query',
      async handler(input, ctx) {
        const me = userIdOf(ctx.actor);
        const user = input.userId ?? me;
        if (user !== me && !(await ctx.can('platform.approval.manage'))) {
          throw new Forbidden({ permission: 'platform.approval.manage', service: ctx.service });
        }
        const rows = await ctx.tx
          .select()
          .from(approvalDelegation)
          .where(
            and(
              eq(approvalDelegation.organizationId, ctx.organizationId),
              user === null
                ? undefined
                : or(
                    eq(approvalDelegation.fromUserId, user),
                    eq(approvalDelegation.toUserId, user),
                  ),
              input.includeRevoked ? undefined : isNull(approvalDelegation.revokedAt),
            ),
          )
          .orderBy(approvalDelegation.startsAt, approvalDelegation.id);
        return rows.map(presentDelegation);
      },
    }),

    escalateApprovals: defineService({
      input: z.object({ asOf: dateInput().optional() }),
      output: z.object({ escalated: z.number().int(), overdue: z.number().int() }),
      permission: 'platform.approval.escalate',
      kind: 'mutation',
      organizationWide: true,
      handler: (input, ctx) => escalate(ctx, input.asOf ?? new Date()),
    }),
  };
}

export type ApprovalServices = ReturnType<typeof approvalServices>;
