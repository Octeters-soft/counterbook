# api-key-security Specification

## Purpose

TBD - created by archiving change harden-access-and-api-surface. Update Purpose after archive.

## Requirements

### Requirement: Rotating an API key cannot escalate

`rotateApiKey` SHALL issue a new secret only when, for every grant the client holds, the caller holds each of that grant's role permissions at the grant's scope or above. For an organization-wide grant, the caller must hold them organization-wide. Permissions an API client may never hold MUST be ignored for this check. The owner and the system actor MUST always pass. A refusal MUST be `PLATFORM_GRANT_ESCALATION` naming the missing permissions. After a refusal, the client's current key MUST keep working and its `rotatedAt` MUST be unchanged.

#### Scenario: Manager without the client's permissions

- **WHEN** a member holds `platform.client.manage` organization-wide but no accounting permission
- **AND** rotates the key of a client granted `accounting.*`
- **THEN** the call is refused with `PLATFORM_GRANT_ESCALATION` listing the accounting permissions
- **AND** the client's existing key still authenticates
- **AND** no new key is returned

#### Scenario: Manager who holds everything the client holds

- **WHEN** a member holding `platform.client.manage` and `accounting.*` organization-wide rotates that client's key
- **THEN** a new key is returned and authenticates as the client
- **AND** the previous key gets 401

#### Scenario: Scoped client grant

- **WHEN** a client is granted a role at Branch A
- **AND** the caller holds that role's permissions at Branch A but not organization-wide
- **THEN** rotation succeeds

### Requirement: Revoking a client never escalates

`revokeApiClient` SHALL NOT require the caller to hold the client's permissions, since revoking only removes access. It MUST stay idempotent.

#### Scenario: Revoke a stronger client

- **WHEN** an organization-wide `platform.client.manage` holder without accounting permissions revokes a client granted `accounting.*`
- **THEN** the call succeeds and the client's key gets 401

### Requirement: Counterbook key format

New and rotated API keys SHALL have the form `cbk_<12 lowercase base32>_<43 base64url>`. The HTTP resolver and `verifyApiKey` MUST accept keys in that form. They MUST also accept keys in the legacy form `oc_<12 lowercase base32>_<43 base64url>` issued by 0.1 and 0.2, with the same stored prefix and secret hash. Any other form MUST resolve to no client (401).

#### Scenario: New key

- **WHEN** `createApiClient` returns a key
- **THEN** the key matches `^cbk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$`

#### Scenario: Legacy key keeps working

- **WHEN** a request carries `Authorization: Bearer oc_<prefix>_<secret>` for an existing, unrevoked client
- **THEN** it authenticates as that client

#### Scenario: Rotating a legacy key

- **WHEN** a client whose key starts with `oc_` is rotated
- **THEN** the new key starts with `cbk_`
- **AND** the old `oc_` key gets 401
