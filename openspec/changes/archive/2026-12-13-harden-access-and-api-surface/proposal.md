## Why

A review of 0.2.0 found two privilege-escalation flaws in platform access control, a crash and log leak on very large amounts, names left over from "opencore" that are costly to change once people depend on them, and three rough edges for integrators. All of them were reproduced against the HTTP API on 2026-12-10:

| #   | Flaw                                                                                                                              | Reproduced                                                                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `rotateApiKey` returns a working key to anyone with `platform.client.manage`, whatever the client is granted.                     | A user who gets 403 on accounts rotated an `accounting.*` client, got 200 on accounts with the new key, and locked the integration out (401). |
| 2   | Platform admin permissions held at one branch act on the whole organization.                                                      | A branch-only admin revoked an org-wide grant, emptied an org-wide role, and moved another branch to the top level (200 each).                |
| 3   | An amount above the column range is a 500, and the error log carries every SQL parameter.                                         | `debit: '99999999999999999999999999999'` → 500 `INTERNAL`; the log line lists the organization id, account ids and amounts.                   |
| 4   | "opencore" is still in API keys (`oc_…`) and in the PII encryption binding (`opencore-pii:v1`). Schemas are already `cb_*`.       | Both are in 0.1.0 and 0.2.0, which are on npm.                                                                                                |
| 5   | Error `message` is a translation key; a wrong method is 404; `drizzle-orm` is a dependency while the README has users install it. | `"message": "errors.FORBIDDEN"`; `PUT /accounting/journals` → 404; the packed manifest lists `drizzle-orm` and `pg` under `dependencies`.     |

The no-escalation rule in ADR 0032 ("no one can grant more than they hold") is the security promise of platform. Flaws 1 and 2 break it. Flaw 4 gets harder to fix with every key issued and every value encrypted. Both should land before the next release.

## What Changes

- **Organization-wide admin.** A service can declare that its permission must be held organization-wide. Core passes that to the authorizer, and platform's authorizer enforces it. Platform marks members, roles, API clients, scopes, PII and approval-rule administration this way.
- **Scoped grant administration.** `grant` and `revoke` check `platform.grant.manage` where the grant is: organization-wide for an organization-wide grant, at the grant's scope or above for a scoped one. `listGrants` shows a branch admin only the grants they can manage.
- **No escalation through API keys.** `rotateApiKey` refuses with `PLATFORM_GRANT_ESCALATION` unless the caller holds every permission the client's grants give, at each grant's scope. This is the same rule `grant` uses. The owner and the system actor stay exempt.
- **Amount bounds.** Integer amount and quantity inputs are limited to the signed 64-bit range, and decimal inputs to the precision of their column. Anything outside that range is a 400 `VALIDATION_FAILED`. A database out-of-range error that still gets through becomes a 422 `VALUE_OUT_OF_RANGE`, not a 500.
- **No query parameters in logs.** Unhandled errors are logged with the SQL text, the Postgres error code and message, and the stack, but never the parameters or Postgres `detail`. This applies to the HTTP handler and to the outbox, which also stores the text as `last_error`.
- **Names.** New API keys start with `cbk_`. `oc_` keys keep working until 1.0. New PII values are sealed as format `v2.` bound to `counterbook-pii:v2:…`. `v1.` values still decrypt, and `rekeyPii` rewrites them. Test databases and the host-app config file drop "oc"/"opencore".
- **Readable errors (BREAKING for display code).** The error body becomes `{ code, message, i18nKey, params }`. `message` is an English sentence, and the translation key moves to `i18nKey`. The client's `ApiError` follows.
- **405.** A path that exists under another method answers 405 `METHOD_NOT_ALLOWED` with an `Allow` header.
- **Peer dependencies.** `drizzle-orm` becomes a peer dependency, and `pg` is no longer a dependency of the core part. The host's own copy is then the only copy.

## Non-goals

- Retrofitting scope checks into accounting, inventory, budget or procurement services. ADR 0032 decision 10 still stands, so a branch-scoped `accounting.*` grant still reaches every branch's accounting. The new organization-wide flag makes that a per-service follow-up.
- Per-scope delegation of scope, role or member administration. Those become organization-wide only.
- Translated message catalogues. Only English messages ship, and `i18nKey` stays for hosts that translate.
- Dropping `oc_` keys or the `v1.` PII format. That waits for 1.0 and its own change.
- CORS, `OPTIONS` or `HEAD` handling.
- A Postgres migration. No table or column changes.

## Capabilities

### New Capabilities

- `admin-access-scoping`: Where an admin permission must be held for platform's administrative services, including organization-wide services and grant administration at a scope.
- `api-key-security`: Rotating an API key without escalation, and the `cbk_` key format with legacy `oc_` keys still accepted.
- `input-range-safety`: Amount and decimal bounds, out-of-range database errors as client errors, and logs with no query parameters.
- `http-error-contract`: The error body with a readable `message` and `i18nKey`, and 405 for a wrong method.
- `package-naming-and-dependencies`: The PII binding with format versioning and rekeying, "opencore" removed from runtime names, and `drizzle-orm` as a peer dependency.

### Modified Capabilities

(none. `integrator-guides` requirements do not change. The guides only get updated text.)

## Impact

- **Core:** `ServiceDefinition` and `AuthorizationRequest` gain `organizationWide`. Errors gain `message` and `i18nKey` on the wire, and `defineError` takes a `message`. `bigintAmount()` and the decimal helper are bounded. `mapDatabaseError` gains the out-of-range codes. There is one shared error describer for logs, and the router answers 405.
- **Platform:** `access.ts` (authorizer, shared escalation check), `services.ts` (grant, revoke, listGrants and the org-wide flags), `clients.ts` (rotate, key format), `scopes.ts`, `pii-services.ts`, the approvals services, `resolver.ts` and `pii.ts`.
- **Every plugin:** messages for every `defineError` (about 155), and local amount and decimal regexes replaced with the core helpers.
- **Client:** `ApiError` exposes `i18nKey`, and its `message` is readable.
- **Packaging:** `packages/*/package.json` dependency fields, `scripts/bundle.mjs` and `scripts/pack-check.mjs`.
- **Tests and examples:** regression tests for each reproduced flaw, `test-utils` database names, and `examples/host-app/src/opencore.config.ts` renamed.
- **Docs:** the access-control (scopes and API keys), PII-encryption and client guides, the README install line, an ADR addendum to 0032 and 0038, and a changeset with upgrade notes. Hosts that show `message` as a translation key must switch to `i18nKey`, and hosts with `oc_` keys should rotate them.
