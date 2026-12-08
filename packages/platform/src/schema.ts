// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const ocPlatform = pgSchema('oc_platform');

/** Members of an organization, for the simple identity pathway only. */
export const organizationMember = ocPlatform.table(
  'organization_member',
  {
    organizationId: text('organization_id').notNull(),
    userId: text('user_id').notNull(),
    isOwner: boolean('is_owner').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: jsonb('created_by').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    uniqueIndex('organization_member_one_owner')
      .on(t.organizationId)
      .where(sql`${t.isOwner}`),
    index('organization_member_user').on(t.userId),
  ],
);

/** A named set of permissions, per organization. */
export const role = ocPlatform.table(
  'role',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    permissions: text('permissions').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('role_key').on(t.organizationId, t.key),
    uniqueIndex('role_org_id').on(t.organizationId, t.id),
  ],
);

/** A branch, site, project … : an instance of a scope type. */
export const scope = ocPlatform.table(
  'scope',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    type: text('type').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    parentId: uuid('parent_id'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('scope_code').on(t.organizationId, t.type, t.code),
    uniqueIndex('scope_org_id').on(t.organizationId, t.id),
    foreignKey({
      columns: [t.organizationId, t.parentId],
      foreignColumns: [t.organizationId, t.id],
      name: 'scope_parent_fk',
    }),
    index('scope_parent').on(t.organizationId, t.parentId),
  ],
);

/** Every ancestor of every scope, itself included at depth 0. */
export const scopeHierarchy = ocPlatform.table(
  'scope_hierarchy',
  {
    organizationId: text('organization_id').notNull(),
    ancestorId: uuid('ancestor_id').notNull(),
    descendantId: uuid('descendant_id').notNull(),
    depth: integer('depth').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ancestorId, t.descendantId] }),
    index('scope_hierarchy_descendant').on(t.descendantId),
    foreignKey({
      columns: [t.organizationId, t.ancestorId],
      foreignColumns: [scope.organizationId, scope.id],
      name: 'scope_hierarchy_ancestor_fk',
    }),
    foreignKey({
      columns: [t.organizationId, t.descendantId],
      foreignColumns: [scope.organizationId, scope.id],
      name: 'scope_hierarchy_descendant_fk',
    }),
  ],
);

/**
 * Another system calling counterbook with a key. The key's secret is stored only as
 * its SHA-256; `key_prefix` finds the client.
 */
export const apiClient = ocPlatform.table(
  'api_client',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    name: text('name').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: jsonb('created_by').notNull(),
  },
  (t) => [
    uniqueIndex('api_client_prefix').on(t.keyPrefix),
    uniqueIndex('api_client_org_id').on(t.organizationId, t.id),
  ],
);

/**
 * A role held by a user or an API client, organization-wide (`scope_id` null) or at a scope and everything under
 * it.
 */
export const roleAssignment = ocPlatform.table(
  'role_assignment',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    userId: text('user_id'),
    clientId: uuid('client_id'),
    roleId: uuid('role_id').notNull(),
    scopeId: uuid('scope_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: jsonb('created_by').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.roleId],
      foreignColumns: [role.organizationId, role.id],
      name: 'role_assignment_role_fk',
    }),
    foreignKey({
      columns: [t.organizationId, t.scopeId],
      foreignColumns: [scope.organizationId, scope.id],
      name: 'role_assignment_scope_fk',
    }),
    foreignKey({
      columns: [t.organizationId, t.clientId],
      foreignColumns: [apiClient.organizationId, apiClient.id],
      name: 'role_assignment_client_fk',
    }),
    check('role_assignment_one_holder', sql`(${t.userId} IS NULL) <> (${t.clientId} IS NULL)`),
    uniqueIndex('role_assignment_client_unique')
      .on(t.organizationId, t.clientId, t.roleId, t.scopeId)
      .where(sql`${t.clientId} IS NOT NULL AND ${t.scopeId} IS NOT NULL`),
    uniqueIndex('role_assignment_client_unique_org_wide')
      .on(t.organizationId, t.clientId, t.roleId)
      .where(sql`${t.clientId} IS NOT NULL AND ${t.scopeId} IS NULL`),
    index('role_assignment_client').on(t.organizationId, t.clientId),
    uniqueIndex('role_assignment_unique')
      .on(t.organizationId, t.userId, t.roleId, t.scopeId)
      .where(sql`${t.scopeId} IS NOT NULL`),
    uniqueIndex('role_assignment_unique_org_wide')
      .on(t.organizationId, t.userId, t.roleId)
      .where(sql`${t.scopeId} IS NULL`),
    index('role_assignment_user').on(t.organizationId, t.userId),
    index('role_assignment_role').on(t.organizationId, t.roleId),
  ],
);

export const APPROVAL_REQUEST_STATUSES = ['open', 'approved', 'rejected', 'cancelled'] as const;
export const APPROVAL_TASK_STATUSES = [
  'open',
  'approved',
  'rejected',
  'skipped',
  'cancelled',
  'escalated',
  'reassigned',
] as const;

/** An approval rule for one document type. Stages and condition are JSON data. */
export const approvalRule = ocPlatform.table(
  'approval_rule',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    documentType: text('document_type').notNull(),
    name: text('name').notNull(),
    priority: integer('priority').notNull(),
    condition: jsonb('condition'),
    stages: jsonb('stages').notNull(),
    allowSelfApproval: boolean('allow_self_approval').notNull().default(false),
    active: boolean('active').notNull().default(true),
    effectiveFrom: text('effective_from'),
    effectiveTo: text('effective_to'),
    rowVersion: integer('row_version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: jsonb('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('approval_rule_org_id').on(t.organizationId, t.id),
    uniqueIndex('approval_rule_priority')
      .on(t.organizationId, t.documentType, t.priority)
      .where(sql`${t.active}`),
    index('approval_rule_type').on(t.organizationId, t.documentType),
  ],
);

/** One submission under approval, with the rule as it was. */
export const approvalRequest = ocPlatform.table(
  'approval_request',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    documentType: text('document_type').notNull(),
    documentId: text('document_id').notNull(),
    ruleId: uuid('rule_id').notNull(),
    ruleSnapshot: jsonb('rule_snapshot').notNull(),
    subject: jsonb('subject').notNull(),
    requestedBy: jsonb('requested_by').notNull(),
    /** User ids that may not approve: the submitter and the document's creator. */
    excludedUsers: text('excluded_users').array().notNull(),
    status: text('status', { enum: APPROVAL_REQUEST_STATUSES }).notNull().default('open'),
    currentStage: integer('current_stage').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('approval_request_org_id').on(t.organizationId, t.id),
    uniqueIndex('approval_request_open')
      .on(t.organizationId, t.documentType, t.documentId)
      .where(sql`${t.status} = 'open'`),
    index('approval_request_document').on(t.organizationId, t.documentType, t.documentId),
    foreignKey({
      columns: [t.organizationId, t.ruleId],
      foreignColumns: [approvalRule.organizationId, approvalRule.id],
      name: 'approval_request_rule_fk',
    }),
  ],
);

/** One approver's part of one step. */
export const approvalTask = ocPlatform.table(
  'approval_task',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    requestId: uuid('request_id').notNull(),
    stage: integer('stage').notNull(),
    step: integer('step').notNull(),
    assigneeUserId: text('assignee_user_id').notNull(),
    delegatedFrom: text('delegated_from'),
    status: text('status', { enum: APPROVAL_TASK_STATUSES }).notNull().default('open'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    escalated: boolean('escalated').notNull().default(false),
    overdueNotifiedAt: timestamp('overdue_notified_at', { withTimezone: true }),
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('approval_task_org_id').on(t.organizationId, t.id),
    foreignKey({
      columns: [t.organizationId, t.requestId],
      foreignColumns: [approvalRequest.organizationId, approvalRequest.id],
      name: 'approval_task_request_fk',
    }),
    index('approval_task_request').on(t.organizationId, t.requestId),
    index('approval_task_assignee')
      .on(t.organizationId, t.assigneeUserId)
      .where(sql`${t.status} = 'open'`),
    index('approval_task_due')
      .on(t.dueAt)
      .where(sql`${t.status} = 'open' AND ${t.dueAt} IS NOT NULL`),
  ],
);

/** The history of a request; insert-only. */
export const approvalHistory = ocPlatform.table(
  'approval_history',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    requestId: uuid('request_id').notNull(),
    taskId: uuid('task_id'),
    kind: text('kind').notNull(),
    actor: jsonb('actor').notNull(),
    stage: integer('stage'),
    comment: text('comment'),
    data: jsonb('data'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.requestId],
      foreignColumns: [approvalRequest.organizationId, approvalRequest.id],
      name: 'approval_history_request_fk',
    }),
    index('approval_history_request').on(t.organizationId, t.requestId),
  ],
);

/** A user's approvals handed to another member for a time range. */
export const approvalDelegation = ocPlatform.table(
  'approval_delegation',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    fromUserId: text('from_user_id').notNull(),
    toUserId: text('to_user_id').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    documentTypes: text('document_types').array(),
    scopeId: uuid('scope_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: jsonb('created_by').notNull(),
  },
  (t) => [
    index('approval_delegation_from').on(t.organizationId, t.fromUserId),
    foreignKey({
      columns: [t.organizationId, t.scopeId],
      foreignColumns: [scope.organizationId, scope.id],
      name: 'approval_delegation_scope_fk',
    }),
    check('approval_delegation_range', sql`${t.startsAt} < ${t.endsAt}`),
    check('approval_delegation_self', sql`${t.fromUserId} <> ${t.toUserId}`),
  ],
);
