# admin-access-scoping Specification

## Purpose

TBD - created by archiving change harden-access-and-api-surface. Update Purpose after archive.

## Requirements

### Requirement: Services can require an organization-wide permission

A service definition SHALL be able to declare `organizationWide: true`. Core MUST pass that flag to the authorizer on every call to the service. Platform's authorizer MUST then allow the call only to the owner, the system actor, or a principal holding the permission from an organization-wide grant. Scoped grants and named scopes MUST NOT satisfy it. Services that do not declare the flag MUST keep today's rules.

#### Scenario: Branch grant does not satisfy an organization-wide service

- **WHEN** a member holds `platform.role.manage` only through a grant at Branch A
- **AND** calls `updateRole` on any role
- **THEN** the call is refused with 403 `FORBIDDEN`
- **AND** the role is unchanged

#### Scenario: Naming a scope does not help

- **WHEN** the same member calls `updateRole` with the scope header naming Branch A
- **THEN** the call is still refused with 403 `FORBIDDEN`

#### Scenario: Organization-wide grant and owner pass

- **WHEN** a member with an organization-wide grant of `platform.role.manage`, or the owner, calls `updateRole`
- **THEN** the call is allowed by the authorizer

#### Scenario: Flag reaches a host authorizer

- **WHEN** a host installs its own authorizer and a service with `organizationWide: true` is called
- **THEN** the authorizer's request has `organizationWide` set to true

### Requirement: Platform administration is organization-wide

Platform SHALL declare `organizationWide: true` on its member services (`addMember`, `removeMember`, `transferOwnership`) and its role services (`createRole`, `updateRole`, `deleteRole`, `installRoleTemplates`). It SHALL do the same for API-client services (`createApiClient`, `rotateApiKey`, `revokeApiClient`, `listApiClients`), scope services (`createScope`, `updateScope`, `moveScope`), PII services (`piiKeyStatus`, `rekeyPii`), and approval-rule services (`createApprovalRule`, `updateApprovalRule`, `deactivateApprovalRule`, `listApprovalRules`, `previewApprovalRule`), and on `listApprovalRequests` and `escalateApprovals`. `listApiClients` MUST require `platform.client.manage`.

#### Scenario: Branch admin cannot move another branch

- **WHEN** a member holds `platform.scope.manage` only at Branch A
- **AND** calls `moveScope` on Branch B
- **THEN** the call is refused with 403 `FORBIDDEN`
- **AND** Branch B keeps its parent

#### Scenario: Branch admin cannot strip an organization-wide role

- **WHEN** a member holds `platform.role.manage` only at Branch A
- **AND** calls `updateRole` with `permissions: []` on a role granted organization-wide
- **THEN** the call is refused with 403 `FORBIDDEN`
- **AND** the role keeps its permissions

#### Scenario: Every listed service is flagged

- **WHEN** the registry of a core with platform installed is inspected
- **THEN** each service named in this requirement has `organizationWide` set to true

### Requirement: Grants are administered where they are

`grant` and `revoke` SHALL require the caller to hold `platform.grant.manage` at the grant's place:

- from an organization-wide grant, for an organization-wide grant;
- organization-wide, or at the grant's scope or one of its ancestors, for a grant at a scope.

The owner and the system actor MUST always pass. The existing no-escalation rule for `grant` MUST still apply. `revoke` MUST NOT require the caller to hold the revoked role's permissions. Revoking an id that does not exist MUST still succeed. Revoking a grant the caller may not administer MUST be refused with 403 `FORBIDDEN` and leave the grant in place.

#### Scenario: Branch admin cannot revoke an organization-wide grant

- **WHEN** a member holds `platform.grant.manage` only at Branch A
- **AND** revokes another member's organization-wide grant
- **THEN** the call is refused with 403 `FORBIDDEN`
- **AND** the grant still exists

#### Scenario: Branch admin revokes inside their branch

- **WHEN** the same member revokes a grant at Branch A or at a scope under it
- **THEN** the call succeeds and the grant is removed

#### Scenario: Branch admin cannot grant at a sibling branch

- **WHEN** a member holds `platform.grant.manage` only at Branch A, and holds a role's permissions organization-wide
- **AND** grants that role at Branch B
- **THEN** the call is refused with 403 `FORBIDDEN`

#### Scenario: Revoking twice

- **WHEN** an organization-wide grant administrator revokes the same grant id twice
- **THEN** both calls succeed

### Requirement: Branch admins list only the grants they can administer

`listGrants` SHALL return every matching grant to the owner, the system actor, and holders of organization-wide `platform.access.read`. For any other caller it MUST return only grants at scopes where the caller holds `platform.grant.manage`, including descendant scopes. It MUST NOT return organization-wide grants to such a caller.

#### Scenario: Branch admin's list

- **WHEN** a member with `platform.access.read` and `platform.grant.manage` only at Branch A lists grants
- **THEN** the result contains grants at Branch A and its descendants
- **AND** it contains no grant at Branch B and no organization-wide grant
