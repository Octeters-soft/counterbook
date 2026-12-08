// SPDX-License-Identifier: MIT
import {
  authorizerPoint,
  contribute,
  definePlugin,
  piiCipherPoint,
  pluginRef,
} from '@counterbook/core';
import { platformAuthorizer } from './access.js';
import { clientServices } from './clients.js';
import { identityPoint, platformEvents, roleTemplatesPoint, scopeTypesPoint } from './model.js';
import type { IdentityProvider } from './model.js';
import * as schema from './schema.js';
import { scopeServices } from './scopes.js';
import { platformServices } from './services.js';
import type { PlatformServices } from './services.js';
import { platformEndpoints } from './endpoints.js';
import { checkPiiOptions } from './pii.js';
import type { PlatformPiiOptions } from './pii.js';
import { piiServices } from './pii-services.js';
import { approvalEvents, approvalPredicatesPoint } from './approvals/model.js';
import { approvalServices } from './approvals/services.js';
import type { ApprovalServices } from './approvals/services.js';
import {
  approvalContributions,
  approvalHooks,
  descriptorsOf,
  familiesOf,
} from './approvals/wiring.js';
import type { ApprovalsOptions } from './approvals/wiring.js';

export * from './model.js';
export {
  clientMayHold,
  covers,
  expand,
  reachableScopes,
  requireScope,
  unknownPermissions,
} from './access.js';
export type { Principal } from './access.js';
export { ApiClientOutput, parseApiKey } from './clients.js';
export type { ApiClient } from './clients.js';
export { apiKeyResolver } from './resolver.js';
export type { VerifyingCore } from './resolver.js';
export { ScopeOutput } from './scopes.js';
export type { Scope } from './scopes.js';
export { ORGANIZATION_HEADER, parseScopes, SCOPE_HEADER, simpleIdentity } from './identity.js';
export type { ResolvedUser, SimpleIdentityOptions } from './identity.js';
export { GrantOutput, MemberOutput, RoleOutput } from './services.js';
export { aesGcmCipher, PiiCipherRequired, PiiDecryptFailed } from './pii.js';
export type { AesGcmCipherOptions, PiiKeyMaterial, PlatformPiiOptions } from './pii.js';
export { PiiKeyStatusOutput } from './pii-services.js';
export {
  ApprovalNoApprover,
  ApprovalNotAssignee,
  ApprovalNotFound,
  ApprovalPending,
  ApprovalRequestClosed,
  ApprovalRuleInvalid,
  ApprovalTaskClosed,
  ApproverSchema,
  ConditionSchema,
  RuleFields,
  StageSchema,
  StepSchema,
  StoredSubject,
  approvalDecided,
  approvalEvents,
  approvalOverdue,
  approvalPredicatesPoint,
  approvalRequested,
  approvalTaskAssigned,
} from './approvals/model.js';
export type {
  ApprovalConditionPredicate,
  Approver,
  Condition,
  Stage,
  Step,
} from './approvals/model.js';
export {
  ApprovalHistoryOutput,
  ApprovalDelegationOutput,
  ApprovalRequestDetail,
  ApprovalRequestOutput,
  ApprovalRuleOutput,
  ApprovalTaskOutput,
  MyApprovalTaskOutput,
} from './approvals/services.js';
export type { ApprovalRequest, ApprovalRule, ApprovalServices } from './approvals/services.js';
export { APPROVALS_CHECK_ID } from './approvals/wiring.js';
export type { ApprovalsOptions } from './approvals/wiring.js';
export type { Grant, PlatformServices, Role } from './services.js';

export type PlatformAllServices = PlatformServices &
  typeof scopeServices &
  typeof clientServices &
  typeof piiServices &
  ApprovalServices;

export const platformRef = pluginRef<'platform', PlatformAllServices>('platform');
export const platformMigrations = new URL('../migrations/', import.meta.url);

export interface PlatformOptions {
  /** Where users and membership come from: `simpleIdentity()` or `betterAuthIdentity()`. */
  readonly identity: IdentityProvider;
  /** Encryption of the PII store. Required in production unless plain text is allowed. */
  readonly pii?: PlatformPiiOptions;
  /** The document families to put under approval rules. */
  readonly approvals?: ApprovalsOptions;
}

/** Role-based access control for every counterbook plugin. */
export function platform(options: PlatformOptions) {
  const { identity } = options;
  checkPiiOptions(options.pii);
  const cipher = options.pii?.cipher;
  const descriptors = descriptorsOf(options.approvals);
  const families = familiesOf(options.approvals);
  return definePlugin({
    id: 'platform',
    version: '0.0.0',
    calls: families,
    calledBy: families,
    schema,
    migrations: { folder: platformMigrations },
    services: {
      ...platformServices(identity),
      ...scopeServices,
      ...clientServices,
      ...piiServices,
      ...approvalServices(descriptors),
    },
    events: { ...platformEvents, ...approvalEvents },
    hooks: approvalHooks(options.approvals, descriptors),
    extensions: {
      identity: identityPoint,
      roleTemplates: roleTemplatesPoint,
      scopeTypes: scopeTypesPoint,
      approvalPredicates: approvalPredicatesPoint,
    },
    contributes: [
      contribute(identityPoint, identity),
      contribute(authorizerPoint, platformAuthorizer(identity)),
      ...(cipher ? [contribute(piiCipherPoint, cipher)] : []),
      ...approvalContributions(options.approvals),
    ],
    endpoints: platformEndpoints,
    permissions: [
      {
        id: 'platform.organization.create',
        description: 'Record a new organization and its owner (system actor only)',
      },
      { id: 'platform.member.manage', description: 'Add and remove members (simple pathway)' },
      { id: 'platform.role.manage', description: 'Create, change and delete roles' },
      { id: 'platform.grant.manage', description: 'Grant and revoke roles' },
      {
        id: 'platform.grant.prune',
        description: 'Delete the grants of former members (system actor only)',
      },
      { id: 'platform.access.read', description: 'Read members, roles, grants and permissions' },
      { id: 'platform.access.self', description: 'Read your own access (every member)' },
      { id: 'platform.scope.manage', description: 'Create, rename, move and deactivate scopes' },
      { id: 'platform.scope.read', description: 'List scopes' },
      { id: 'platform.client.manage', description: 'Create, rotate and revoke API clients' },
      {
        id: 'platform.client.verify',
        description: 'Check an API key (system actor only, for the HTTP resolver)',
      },
      { id: 'platform.pii.manage', description: 'See PII key usage and re-encrypt personal data' },
      {
        id: 'platform.approval.configure',
        description: 'Create, change and preview approval rules',
      },
      { id: 'platform.approval.read', description: 'Read every approval request' },
      {
        id: 'platform.approval.manage',
        description: "Cancel requests, reassign tasks and manage other users' delegations",
      },
      { id: 'platform.approval.escalate', description: 'Run the approval escalation scan' },
      {
        id: 'platform.approval.self',
        description: 'Decide your own approval tasks and manage your delegations (every member)',
      },
    ],
  });
}
