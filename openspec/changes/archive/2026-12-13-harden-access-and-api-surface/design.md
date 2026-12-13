## Context

**How access is checked today.** `runEntry` in `packages/core/src/core.ts` asks the authorizer once per call, with the call's named scopes. Platform's authorizer (`packages/platform/src/access.ts:256`) has two rules:

- A call that names scopes needs the permission at each of them or above.
- A call that names none needs it "anywhere" (`holdsAnywhere`), and the service is then expected to narrow what it touches (ADR 0032 §10, decision 8).

Platform's own administrative services never narrow. A branch-only `platform.grant.manage` therefore passes the authorizer, and `revoke`, `moveScope`, `deleteRole` and the remove-permissions side of `updateRole` act organization-wide. `grant` and the add-permissions side of `updateRole` call `requireNoEscalation`. That helper checks the role's permissions, not where the caller holds `grant.manage`.

**API keys.** `rotateApiKey` (`packages/platform/src/clients.ts:115`) checks only `platform.client.manage` and returns the new secret to the caller. The secret carries every grant the client has. `requireNoEscalation` lives inside the `platformServices` closure, so `clients.ts` cannot call it.

**Amounts.** `bigintAmount()` (`packages/core/src/money.ts:137`) accepts any integer string. Accounting stores lines in `bigint` columns (`journal_line.debit`), so a 29-digit amount reaches Postgres and fails with SQLSTATE 22003. Elsewhere:

- Ledger balances are `numeric(38,0)`.
- Several plugins keep their own `DecimalString` and `amountString` regexes over `numeric(20,6)` and `numeric(38,12)` columns.

`mapDatabaseError` already maps 23505 and 23503 to `CONFLICT`, but not 22003. `http.ts:131` logs `err.stack`. For a Drizzle query error, the stack's first line is `Failed query: … params: …`. The outbox logs and stores the same text with `errorText(err)`.

**Names.** Schemas are already `cb_*` (the plain-schema-names change). Three places still use the old names:

- API keys are `oc_<12 base32>_<43 base64url>`. Only the 12-character part is stored (`key_prefix`), so the literal `oc_` is not in the database.
- PII values are `v1.` + base64url(iv‖ciphertext‖tag), with AAD `opencore-pii:v1:<org>:<ref>`.
- `rekeyPii` re-encrypts rows whose key id or search key id is not current.

0.1.0 and 0.2.0 are on npm, so keys and ciphertexts in the old forms may exist.

**Errors and routing.** `CounterbookError.toJSON()` puts `errors.<CODE>` in `message`. There are about 155 `defineError` calls across packages, none with prose. The router `continue`s on a method mismatch and ends in `NotFound`.

**Packaging.** Each part lists `drizzle-orm` in `dependencies`. Core also lists `pg`, which only `test-utils` imports. `scripts/bundle.mjs` copies part dependencies into the umbrella manifest, so `counterbook` depends on both, while the README tells hosts to `pnpm add counterbook drizzle-orm pg`.

## Goals / Non-Goals

**Goals:**

- Close flaws 1 and 2 at the access layer, so a new platform service gets the right check by declaring it, not by remembering to call a helper.
- One escalation rule, used by `grant`, `updateRole` and `rotateApiKey`.
- No request input can turn into a 500 through a numeric overflow, and no log line or stored error text carries query parameters.
- Fix the names before more keys and ciphertexts exist, without breaking anyone on 0.2.0.
- An error body a developer can read, and HTTP status codes that match what went wrong.

**Non-Goals:**

- Scope checks inside accounting, inventory, budget and procurement services.
- Delegating scope, role or member administration to a branch.
- Message catalogues in other languages.
- Removing `oc_` keys or `v1.` ciphertexts. That is for 1.0.
- Any table or column migration.

## Decisions

### 1. An `organizationWide` flag on services, enforced by the authorizer

Add `organizationWide?: boolean` to `ServiceDefinition`, carry it on `RegisteredService`, and pass it on `AuthorizationRequest`. When it is set, `platformAuthorizer` answers `holdsEverywhere(access, permission)`: owner, system, or an organization-wide grant. Named scopes are then ignored. `allowAllAuthorizer` is unaffected. Host authorizers receive the field and are documented to honour it.

_Why here, not in each handler:_ the bug class is "an admin service forgot to narrow". A declarative flag is visible in the service definition, testable by a sweep over the registry, and reusable by other plugins for their own organization-level setup services. _Alternative considered:_ change decision 8 so every call without scopes needs an organization-wide grant. That breaks the events-agency pattern, where a branch clerk lists their own bookings without naming a scope.

### 2. Which platform services are organization-wide

| Organization-wide (`organizationWide: true`)                                                                                 | Stay "anywhere", and why                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `addMember`, `removeMember`, `transferOwnership` (members are organization-level)                                            | `grant`, `revoke`: checked per grant inside the handler (decision 3)                                                                                              |
| `createRole`, `updateRole`, `deleteRole`, `installRoleTemplates` (a role is one object shared by every scope)                | `listGrants`: narrowed to manageable grants (decision 3)                                                                                                          |
| `createApiClient`, `rotateApiKey`, `revokeApiClient`, `listApiClients` (API clients have no scope)                           | `listMembers`, `listRoles`, `listPermissions`, `listScopes`: a branch admin needs them to pick whom to grant what, and none of them reveals another branch's data |
| `createScope`, `updateScope`, `moveScope` (moving a scope changes who reaches it)                                            | `myAccess`, the `platform.approval.self` services: about the caller only                                                                                          |
| `piiKeyStatus`, `rekeyPii`; `create/update/deactivate/list/previewApprovalRule`; `listApprovalRequests`; `escalateApprovals` |                                                                                                                                                                   |

`listApiClients` moves from `platform.access.read` to `platform.client.manage`. Client names and prefixes are client administration, not general access reading.

_Why organization-wide scope administration:_ moving branch B under branch A gives A's admins B. Per-scope rules ("hold `scope.manage` at the scope and at the new parent") are sound, but they are a feature, not a fix. Organization-wide is the safe default, and delegation can be added later without breaking callers.

### 3. Grant administration is checked where the grant is

`grant` and `revoke` keep the "anywhere" authorizer check, so a branch admin can reach them. Inside the handler:

- **grant:** after loading the target scope, the caller must hold `platform.grant.manage` with `holdsAt(access, 'platform.grant.manage', ancestors)`, or `holdsEverywhere` for an organization-wide grant. The existing no-escalation check then runs as today.
- **revoke:** select the grant `FOR UPDATE` first, apply the same `grant.manage` placement check for its scope, then delete. An unknown or already-deleted id still answers `{ ok: true }`, as today. A grant the caller cannot manage answers 403 `FORBIDDEN`, not `NOT_FOUND`, because grant ids are only visible through `listGrants`. Revoking does not require holding the role's permissions, since it only takes access away.
- **listGrants:** a caller with organization-wide `platform.access.read` sees everything. Otherwise the result is limited to grants whose scope is in `reachableScopes(ctx, 'platform.grant.manage')`. Organization-wide grants are hidden from a branch admin.

### 4. One shared escalation check, used by rotation

Move `missing()` and `requireNoEscalation()` from the `platformServices` closure into `access.ts` as `requireNoEscalation(ctx, identity, permissions, ancestors?)`. Both `services.ts` and `clients.ts` import it. `clientServices` becomes `clientServices(identity)` so it can read the caller's access, matching `platformServices(identity)`.

`rotateApiKey` loads the client's grants (role permissions and scope ancestors) and, for each grant, requires no escalation at that grant's scope. Only then does it issue the new secret. Refusal is `PLATFORM_GRANT_ESCALATION` with the missing permissions, and the old key keeps working. Permissions a client may never hold (`clientMayHold`) are skipped, because the new key cannot use them either. `revokeApiClient` needs no escalation check, since it only removes access.

_Alternative considered:_ never return a rotated key to anyone but the creator. Platform does not keep the creator as an owner of the client, and this would also stop legitimate rotation by another admin.

### 5. Key format `cbk_`, with `oc_` still accepted

New keys are `cbk_<12 base32>_<43 base64url>`. `parseApiKey` and the resolver's `BEARER` pattern accept `cbk_` and `oc_`. The lookup uses only the 12-character prefix and the secret hash, so no data changes. A key issued by 0.1 or 0.2 keeps working until the 1.0 change removes `oc_`. Rotating such a key returns a `cbk_` key.

_Why `cbk_` rather than `cb_`:_ a distinct, three-letter, Counter-Book-Key prefix is easy for secret scanners to match. It also does not look like the `cb_*` schema names in logs. This is listed as a maintainer decision below.

### 6. PII format `v2.` with a counterbook binding, `v1.` still readable

- **Encrypt:** writes `v2.` + base64url(iv‖ciphertext‖tag) with AAD `counterbook-pii:v2:<organizationId>:<ref>`.
- **Decrypt:** chooses the AAD from the stored prefix. `v1.` keeps `opencore-pii:v1:…`, and `v2.` uses the new string.
- **Rekey:** core's `PiiCipher` gains an optional `staleFormats?: readonly string[]` (here `['v1.']`). Core's `rekey` treats a row as stale when `encrypted_value LIKE '<prefix>%'` for any listed prefix, as well as when the key id or search key id is old. `piiKeyStatus` reports the count of rows in a stale format, so an operator can see when re-encryption is done.

No migration is needed. Data is converted in place by `rekeyPii`, which operators already run after rotating keys. The legacy string stays in one function, commented, until 1.0 removes `v1.`.

### 7. Bounded amounts, and out-of-range database errors as 422

- `bigintAmount()` refines to `-(2^63-1) ≤ x ≤ 2^63-1` and reports `too_big` or `too_small` on the field path. Both the `bigint` and the string branch are checked.
- Add `boundedDecimal({ precision, scale })` in `core/money`. It is a decimal string with at most `precision - scale` integer digits and `scale` fraction digits, matching the column.
- Replace the local regexes with these helpers: `amountString` in ledger and accounting, `DecimalString` in accounting tax, retention and trade and in item services, and `MinorUnits` in party. Direct `z.bigint()` service inputs that hold amounts become `bigintAmount()`.
- `mapDatabaseError` maps SQLSTATE `22003` (numeric out of range), `22008` (datetime overflow) and `22001` (string too long) to a new core error, `VALUE_OUT_OF_RANGE` (422), with params `{ reason }` and no values. This is the safety net for sums that overflow even though each input was in range, such as a balance accumulated in a `bigint` column.

_Why 400 for inputs but 422 for the net:_ input bounds are known before the call runs and belong with the field's other validation issues. A database overflow is a business-state problem, such as a total that grew too large, and no input path can be named for it.

### 8. One error describer for logs

Add `describeError(err)` in core and use it in `http.ts` and in the outbox's `errorText`. It returns:

- `name`, plus `code` for a Counterbook error.
- `message` with any `\nparams:` tail removed.
- `query` for a Drizzle query error, which is the SQL text only.
- `sqlState`, `pgMessage`, `table`, `column` and `constraint` from a Postgres cause.
- `stack` frames without the message line.

It never includes `params` or Postgres `detail`, because `detail` echoes key values such as `Key (email)=(…)`.

### 9. Readable error messages

- `defineError(code, { status, message })`. `message` is a string with `{param}` placeholders, or `(params) => string`. If it is omitted, the message defaults to the code in sentence case ("Platform grant escalation"), so third-party plugins keep compiling.
- `CounterbookError.message` becomes the rendered English text, and `i18nKey` stays `errors.<CODE>`.
- `toJSON()` returns `{ code, message, i18nKey, params }`.
- The client's `ApiError` gains `i18nKey` and uses the server's `message`.
- A repository test walks every plugin's registered errors and fails on any without an explicit message, so ours never fall back to the default.

Placeholders render only declared params, not values from the request body, so a message cannot echo personal data that is not already in `params`.

### 10. 405 with `Allow`

While matching, the router collects the methods of routes whose path matches. If none matches the method but at least one matches the path, it throws a new core error, `METHOD_NOT_ALLOWED` (405, params `{ allowed }`), and the response carries `Allow: <methods>`. This happens before authentication, exactly where `NotFound` is thrown today, so it reveals no more than a 404 does.

### 11. `drizzle-orm` as a peer dependency

In every part's `package.json`:

- Move `drizzle-orm` from `dependencies` to `peerDependencies` (same range) and to `devDependencies` for the build.
- Remove `pg` from core.
- `test-utils` keeps `pg` and `@types/pg`, and the bundle already turns those into optional peers.

`scripts/bundle.mjs` needs no new logic, because peers already pass through. `scripts/pack-check.mjs` asserts that `drizzle-orm` is a required peer and that neither `drizzle-orm` nor `pg` is a dependency. The README install line already matches.

## Risks / Trade-offs

- **[Integrators with a branch-scoped role-, member- or scope-admin lose those actions]** → This is intended. The changeset says so, names the services, and suggests an organization-wide grant for real administrators.
- **[A host authorizer ignores `organizationWide`]** → Then nothing changes for that host, which is no worse than today. The access-control guide and the `Authorizer` doc comment state the contract, and a core test shows `organizationWide` reaching the authorizer.
- **[Some integration rotates keys as an admin without the client's permissions]** → That is the escalation being closed. The error names the missing permissions, and the owner can still rotate.
- **[Changing `message` breaks display code that used it as a translation key]** → It is a 0.x change with exact-version pinning, the key is still sent as `i18nKey`, and the changeset leads with it.
- **[Writing about 155 messages is tedious and may drift from the codes]** → A test enforces presence. Messages are written per package in separate tasks.
- **[`v1.` and `oc_` support outlives its purpose]** → Both are in one function each, marked for removal in the 1.0 change, and `piiKeyStatus` shows when `v1.` rows are gone.
- **[A bound on amounts rejects a legitimate value]** → Signed 64-bit minor units exceed 92 quadrillion even at a precision of 2. Ledger's `numeric(38,0)` balances are unaffected, and only inputs are bounded.
- **[Peer dependency warnings for hosts that forgot `drizzle-orm`]** → The README already installs it, and a missing peer now fails loudly instead of silently bundling a second copy.

## Migration Plan

Ship as 0.3.0 with one changeset whose upgrade notes cover:

1. Branch-scoped admins of members, roles, scopes, API clients, PII or approval rules need an organization-wide grant.
2. Read `i18nKey` where `message` was treated as a key.
3. Rotate `oc_` keys at leisure. They still work.
4. Run `platform.rekeyPii` until `piiKeyStatus` reports no `v1.` rows.
5. Make sure the host depends on `drizzle-orm` itself.

There is no database migration. Rollback is reinstalling 0.2.0. `v2.` values written in between would not decrypt under 0.2.0, so the notes say to roll back before running `rekeyPii`, or not at all.

## Decisions needed from the maintainer

1. **Key prefix `cbk_`** (alternative `cb_`). _Recommend: `cbk_`._
2. **Scope, role and member administration organization-wide only** in this change (decision 2). _Recommend: approve. Per-scope delegation is a later feature._
3. **Keep `oc_` keys and `v1.` PII readable until 1.0**, not drop them now. _Recommend: approve, because 0.1.0 and 0.2.0 are published._
4. **`message` becomes English text and the key moves to `i18nKey`**, not adding a separate `detail` field and leaving `message` as is. _Recommend: approve. It matches what every HTTP client shows by default._
