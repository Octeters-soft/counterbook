## 1. Regression tests first

- [x] 1.1 Add `examples/host-app/test/security-regressions.test.ts` with the five reproductions from the review, run over HTTP with `apiKeyResolver(identity, () => t.core)`:
  - rotating an `accounting.*` client as a `platform.client.manage`-only member;
  - a Branch-A-only admin revoking an org-wide grant, emptying an org-wide role, and moving Branch B;
  - a 29-digit journal debit;
  - `PUT /accounting/journals`;
  - the `FORBIDDEN` body.

  Mark each `it.fails` against today's behaviour. Verify `pnpm --filter @counterbook-examples/host-app test security-regressions` reports five expected failures.
  _Done as plain `it` tests, confirmed failing on the unchanged code (baseline run of 2026-12-10), so 10.4's flip was not needed._

## 2. Organization-wide services in core

- [x] 2.1 Add `organizationWide?: boolean` to `ServiceDefinition` (`packages/core/src/plugin.ts`), carry it on the registered service, and pass it as `organizationWide` on `AuthorizationRequest` (`packages/core/src/points.ts`, `runEntry` in `core.ts`). Document the contract on `Authorizer`. Verify with a core test whose spy authorizer sees `organizationWide: true` for a flagged service and `false` otherwise.
- [x] 2.2 In `platformAuthorizer` (`packages/platform/src/access.ts`), return `holdsEverywhere(access, permission)` when `organizationWide` is set, ignoring named scopes. Verify with a platform test where a scoped grant, with or without the scope header, is refused, and an org-wide grant and the owner are allowed.

## 3. Platform administration scoping

- [x] 3.1 Set `organizationWide: true` on the member, role, API-client, scope, PII and approval-rule services, and on `listApprovalRequests` and `escalateApprovals`, as listed in design decision 2. Change `listApiClients` to `platform.client.manage`. Verify with a test that walks `core` registry services and asserts exactly that set is flagged.
- [x] 3.2 Move `missing` and `requireNoEscalation` out of the `platformServices` closure into `access.ts`, taking `identity`. Verify the existing escalation tests in `packages/platform/test` still pass.
- [x] 3.3 In `grant`, require `platform.grant.manage` at the target scope or above, or org-wide for an org-wide grant, before the escalation check. Verify with tests that a Branch-A admin can grant at A and under it, and is refused 403 at Branch B and org-wide.
- [x] 3.4 Rewrite `revoke` to select the grant `FOR UPDATE`, apply the same placement check, then delete. Keep the unknown-id no-op. Verify with tests that a Branch-A admin is refused 403 on an org-wide grant (the grant remains), succeeds at A, and that revoking twice succeeds.
- [x] 3.5 Narrow `listGrants` for callers without org-wide `platform.access.read` to grants in `reachableScopes(ctx, 'platform.grant.manage')`, excluding org-wide grants. Verify with a test listing as a Branch-A admin with grants at A, at a child of A, at B, and org-wide.

## 4. API key rotation and format

- [x] 4.1 Turn `clientServices` into `clientServices(identity)` and wire it in `packages/platform/src/index.ts`. Verify that typecheck passes and the existing client tests are green.
      _Done differently: `rotateApiKey` reads the identity with `identityOf(ctx)`, as `requireScope` does, so `clientServices` and the plugin's service types stay unchanged._
- [x] 4.2 In `rotateApiKey`, load the client's grants with role permissions and scope ancestors, filter out permissions with `clientMayHold`, and call `requireNoEscalation` per grant before issuing a key. Verify with tests: escalation is refused with `PLATFORM_GRANT_ESCALATION`, and the old key still authenticates while `rotatedAt` is unchanged; a holder of the client's permissions succeeds; a scoped client grant succeeds with permissions held at that scope; the owner succeeds.
- [x] 4.3 Issue keys as `cbk_…`, and accept `cbk_` and `oc_` in `parseApiKey` (`clients.ts`) and in `BEARER` (`resolver.ts`). Mark the `oc_` branch for removal at 1.0. Verify with tests that a new key matches `^cbk_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$`, a hand-built `oc_` key for an existing prefix and secret authenticates, and rotating it returns `cbk_` while the old key gets 401.
- [x] 4.4 Update `examples/host-app/test/client.test.ts` (`/^oc_/` expectation and `Bearer oc_nothing_wrong`). Verify the host-app suite passes.

## 5. Amount bounds and database range errors

- [x] 5.1 Bound `bigintAmount()` in `packages/core/src/money.ts` to ±(2^63−1) on both branches, and add `boundedDecimal({ precision, scale })`. Verify with core unit tests at the limits, one past them, and for too many fraction digits.
- [x] 5.2 Replace local amount and decimal schemas: `amountString` in ledger and accounting `model.ts`, `DecimalString` in accounting `tax.ts`, `retention.ts` and `trade.ts` and in item `services.ts`, and `MinorUnits` in party `model.ts`. Also replace amount-typed bare `z.bigint()` service inputs. Use each target column's precision and scale. Verify with `grep -rnE "regex\(/\^-\?\\\\d" packages/*/src`, which leaves only non-amount patterns, and with all package tests green.
- [x] 5.3 Add `VALUE_OUT_OF_RANGE` (422) to core errors and map SQLSTATE `22003`, `22008` and `22001` in `mapDatabaseError`, with no statement values in params. Verify with a core test whose service inserts an out-of-range `bigint` directly and gets 422.

## 6. Log redaction

- [x] 6.1 Add `describeError(err)` in core as design decision 8 describes, and use it in `http.ts` and in the outbox's `errorText`. Verify with a test that fails an insert carrying a marker email through HTTP and an async listener, then asserts the captured log and the outbox row's `last_error` contain the SQLSTATE and not the marker.

## 7. Error messages and 405

- [x] 7.1 Extend `defineError` with `message` (template or function), render it into `CounterbookError.message`, and return `{ code, message, i18nKey, params }` from `toJSON()`. Default to the sentence-cased code. Verify with core tests for a template, a function, and the default.
- [x] 7.2 Write messages for core's errors and add a repository test (`packages/counterbook/test`) that walks every exported error class from each part and the examples and fails on any without an explicit message. Verify the test fails, listing the remaining packages.
- [x] 7.3 Write messages for ledger, party and item errors. Verify the 7.2 test no longer lists them.
- [x] 7.4 Write messages for accounting errors. Verify the 7.2 test no longer lists accounting.
- [x] 7.5 Write messages for inventory, budget, procurement, platform (including approvals and PII), client, and the examples. Verify the 7.2 test passes.
- [x] 7.6 Add `i18nKey` to the client's `ApiError` and its `isErrorBody` check, keep the server `message`, and give client-side errors `errors.<code>`. Verify with client tests for a server 403 and a non-JSON body.
- [x] 7.7 Add `METHOD_NOT_ALLOWED` (405) and make the router collect path-matching methods, throwing with an `Allow` header before `resolve(request)`. Verify with core HTTP tests for a single-method path, a GET+POST path, and an unknown path still returning 404.
- [x] 7.8 Update tests that assert `message: 'errors.…'` (`grep -rn "'errors\." packages examples`). Verify `pnpm test` is green.

## 8. Names

- [x] 8.1 In `packages/platform/src/pii.ts`, seal new values as `v2.` with `counterbook-pii:v2:…`, and decrypt by prefix, keeping `opencore-pii:v1` for `v1.` and marking it for removal at 1.0. Verify with a test that decrypts a fixture sealed by the 0.2 code and round-trips a new value.
- [x] 8.2 Add optional `staleFormats` to core's `PiiCipher`, set it to `['v1.']` in `aesGcmCipher`, treat matching rows as stale in core `rekey`, and count them in `piiKeyStatus`. Verify with a test where `v1.` rows under the current key are rewritten to `v2.` and the stale count drops to 0.
- [x] 8.3 Rename `oc_test_` and `oc_tpl_` in `packages/test-utils/src`, and `examples/host-app/src/opencore.config.ts` to `counterbook.config.ts`, updating every reference. Verify that `grep -rn "opencore\|oc_" packages/*/src examples/*/src` matches only the two legacy items from 4.3 and 8.1, and that the host-app server and tests start.

## 9. Dependencies

- [x] 9.1 In each part's `package.json`, move `drizzle-orm` to `peerDependencies` and `devDependencies`, and remove `pg` from core. Run `pnpm install`. Verify `pnpm build` and `pnpm typecheck` succeed.
- [x] 9.2 Make `scripts/pack-check.mjs` assert that `drizzle-orm` is a required peer and that neither `drizzle-orm` nor `pg` is in `dependencies`. Verify `pnpm check:pack` passes, and fails when `drizzle-orm` is temporarily put back into a part's dependencies.

## 10. Docs, release notes and final check

- [x] 10.1 Update `docs/guides/access-control.md`: org-wide administrative services, grant administration at a scope, `organizationWide` for host authorizers and plugin authors, rotation needing the client's permissions, and the `cbk_` format. Update `docs/guides/pii-encryption.md` (`v2.`, rekeying `v1.`) and `docs/guides/client.md` (`message` and `i18nKey`). Verify `pnpm --filter @counterbook-examples/docs typecheck` passes.
- [x] 10.2 Add addenda to ADR 0032 (decision 8 narrowed by `organizationWide`, grant placement rule) and ADR 0038 (`v2.` format), and update `docs/STATUS.md`. Verify the links resolve in the docs build.
- [x] 10.3 Add a changeset for 0.3.0 with the five upgrade notes from the design's migration plan. Verify `pnpm changeset status` lists it.
- [x] 10.4 Flip the `it.fails` markers in `security-regressions.test.ts` to `it`. Verify `pnpm check` and `pnpm check:pack` are green.
