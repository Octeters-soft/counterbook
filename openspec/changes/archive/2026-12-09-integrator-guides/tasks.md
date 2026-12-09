## 1. Getting started

- [x] 1.1 Add `docs/guides/getting-started.md` that states Node.js 22, PostgreSQL 16, and an exact `0.x` version pin, and creates a core with `drizzleAdapter`, `platform({ identity: simpleIdentity(...) })`, `ledger()`, `party()`, and `accounting()`. Verify the page says party is registered because accounting depends on it.
- [x] 1.2 In that guide, show `migrate()` and `start()`, then `platform.createOrganization` with a system actor, a user call context, `accounting.setup`, a fiscal year, two accounts, `createJournal`, `submitDocument`, and `trialBalance`, with `bigint` minor units. Verify the journal is posted only after migrate and start.
- [x] 1.3 Close the guide by pointing server calls at `core.api` and browser or service calls at `docs/guides/client.md`. Verify it does not re-explain the client.

## 2. Mounting

- [x] 2.1 Add `docs/guides/mounting.md` whose config module default-exports the core for `counterbook migrate --config`, and show `core.handler` on Hono, the Next.js App Router, and a Node `http` server modeled on `examples/host-app/src/server.ts`. Fence the framework fragments as `ts no-check`. Verify all three use `basePath` and the `x-counterbook-organization` header.
- [x] 2.2 Cover `resolveCallContext` and the `Idempotency-Key` header, and link `docs/guides/idempotency-and-pii.md` and `docs/guides/access-control.md` instead of copying better-auth setup. Verify the access-control page is linked, not duplicated.
- [x] 2.3 Document scheduled `core.idempotency.cleanup()` and `core.events.cleanup()`, the application-role `statement_timeout` and `idle_in_transaction_session_timeout`, and `core.events.lag()` when delivery stalls. Verify those four names appear.

## 3. First organization

- [x] 3.1 Add `docs/guides/first-organization.md` that uses a system actor for sign-up and seeding and a user actor afterwards, and shows that the owner already holds every permission before `addMember`, `createRole`, and `grant`. Verify the owner is not granted a role in the sample.
- [x] 3.2 State that accounting fails with `ACCOUNTING_NOT_SET_UP` until `setup`, that currency and precision lock after the first posting, and that a fiscal year is required before posting. Show a chart of accounts as hand-built accounts or `applyCoaTemplate`, linking `docs/guides/accounting.md`. Verify the error code and the link are both present.
- [x] 3.3 State that later calls send `organizationId` on the call context or the `x-counterbook-organization` header. Verify both are named.

## 4. Plugins

- [x] 4.1 Add `docs/guides/plugins.md` with the `createCore` set for each area, read from each plugin's declared `dependsOn`: accounting needs ledger and party; inventory needs ledger, accounting, and item, and therefore party; budget needs ledger and accounting, and therefore party; procurement needs ledger, accounting, party, item, inventory, and budget; party, item, and ledger declare none. Verify the table matches the current `dependsOn` fields.
- [x] 4.2 State that a missing dependency makes `createCore` throw `CORE_CONFIG_INVALID`, that platform is what checks calls, and that without platform the host supplies an authorizer, with tests pointed at `allowAllAuthorizer()` from `counterbook/test-utils`. Link the inventory, budget, and procurement package pages. Verify those links and the error code are present.

## 5. Navigation and check

- [x] 5.1 Prepend `getting-started`, `mounting`, `first-organization`, and `plugins` to the `guides` array in `docs/.vitepress/config.mts` and to the list in `docs/guides/README.md`. Add Getting started to the documentation list in the root `README.md`. Verify the four new pages are the first four guide entries and the existing topic guides are unchanged.
- [x] 5.2 In the new guides, cite `examples/host-app` and say that `hostPlugins()` allows every call while `hostPluginsWithPlatform` is the integrator path. Verify that sentence appears wherever the host app is cited.
- [x] 5.3 Run `pnpm --filter @counterbook-examples/docs typecheck` and fix any new guide fence that fails. Verify the command exits 0.
