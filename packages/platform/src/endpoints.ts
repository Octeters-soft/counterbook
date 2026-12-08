// SPDX-License-Identifier: MIT
import type { EndpointDefinition } from '@counterbook/core';

/**
 * The plugin's HTTP endpoints. The plugin and its client (`./client`) both read this list, so
 * they cannot drift. Keep this file free of runtime imports.
 */
export const platformEndpoints = [
  { method: 'POST', path: '/platform/members', service: 'addMember' },
  { method: 'POST', path: '/platform/members/remove', service: 'removeMember' },
  {
    method: 'POST',
    path: '/platform/members/transfer-ownership',
    service: 'transferOwnership',
  },
  { method: 'POST', path: '/platform/members/list', service: 'listMembers' },
  { method: 'POST', path: '/platform/permissions/list', service: 'listPermissions' },
  { method: 'POST', path: '/platform/roles', service: 'createRole' },
  { method: 'POST', path: '/platform/roles/update', service: 'updateRole' },
  { method: 'POST', path: '/platform/roles/delete', service: 'deleteRole' },
  { method: 'POST', path: '/platform/roles/list', service: 'listRoles' },
  {
    method: 'POST',
    path: '/platform/roles/install-templates',
    service: 'installRoleTemplates',
  },
  { method: 'POST', path: '/platform/grants', service: 'grant' },
  { method: 'POST', path: '/platform/grants/revoke', service: 'revoke' },
  { method: 'POST', path: '/platform/grants/list', service: 'listGrants' },
  { method: 'POST', path: '/platform/grants/prune', service: 'pruneGrants' },
  { method: 'POST', path: '/platform/access/me', service: 'myAccess' },
  { method: 'POST', path: '/platform/scopes', service: 'createScope' },
  { method: 'POST', path: '/platform/scopes/update', service: 'updateScope' },
  { method: 'POST', path: '/platform/scopes/move', service: 'moveScope' },
  { method: 'POST', path: '/platform/scopes/list', service: 'listScopes' },
  { method: 'POST', path: '/platform/api-clients', service: 'createApiClient' },
  { method: 'POST', path: '/platform/api-clients/rotate', service: 'rotateApiKey' },
  { method: 'POST', path: '/platform/api-clients/revoke', service: 'revokeApiClient' },
  { method: 'POST', path: '/platform/api-clients/list', service: 'listApiClients' },
  { method: 'POST', path: '/platform/pii/key-status', service: 'piiKeyStatus' },
  { method: 'POST', path: '/platform/pii/rekey', service: 'rekeyPii' },
  { method: 'POST', path: '/platform/approval-rules', service: 'createApprovalRule' },
  { method: 'POST', path: '/platform/approval-rules/update', service: 'updateApprovalRule' },
  {
    method: 'POST',
    path: '/platform/approval-rules/deactivate',
    service: 'deactivateApprovalRule',
  },
  { method: 'POST', path: '/platform/approval-rules/list', service: 'listApprovalRules' },
  { method: 'POST', path: '/platform/approval-rules/preview', service: 'previewApprovalRule' },
  { method: 'POST', path: '/platform/approvals/decide', service: 'decideApproval' },
  { method: 'POST', path: '/platform/approvals/reassign', service: 'reassignApprovalTask' },
  { method: 'POST', path: '/platform/approvals/cancel', service: 'cancelApprovalRequest' },
  { method: 'POST', path: '/platform/approvals/comment', service: 'commentOnApproval' },
  { method: 'POST', path: '/platform/approvals/get', service: 'getApprovalRequest' },
  { method: 'POST', path: '/platform/approvals/mine', service: 'listMyApprovalTasks' },
  { method: 'POST', path: '/platform/approvals/list', service: 'listApprovalRequests' },
  { method: 'POST', path: '/platform/approvals/escalate', service: 'escalateApprovals' },
  {
    method: 'POST',
    path: '/platform/approval-delegations',
    service: 'createApprovalDelegation',
  },
  {
    method: 'POST',
    path: '/platform/approval-delegations/revoke',
    service: 'revokeApprovalDelegation',
  },
  {
    method: 'POST',
    path: '/platform/approval-delegations/list',
    service: 'listApprovalDelegations',
  },
] as const satisfies readonly EndpointDefinition[];
