# Integrator Guides Specification

## Purpose

The four guides an integrator follows from installing Counter Book to a posted journal behind their own login: how the core is created, how the HTTP handler is mounted, how the first organization is seeded, and which plugins to register.

## Requirements

### Requirement: Getting started guide

The docs SHALL include a Getting started guide that a reader can follow from an empty project to a posted, balanced journal and a trial balance. The guide MUST state Node.js 22 or later, PostgreSQL 16 or later, and that `0.x` requires an exact version pin. Its core MUST be created with `drizzleAdapter`, `platform` using `simpleIdentity`, `ledger`, `party`, and `accounting`. It MUST show `migrate()` and `start()` before the first business call. It MUST create the organization with `platform.createOrganization` and a system actor, then use a user call context for `accounting.setup`, a fiscal year, two accounts, `createJournal`, `submitDocument`, and `trialBalance`. Amounts in that journal MUST be `bigint` minor units. The guide MUST end by pointing at in-process `core.api` calls and at the typed-client guide for browser and service calls.

#### Scenario: Smallest working core

- **WHEN** a reader follows Getting started
- **THEN** the page shows one config that registers platform, ledger, party, and accounting
- **AND** it shows `migrate()` and `start()` before the journal is posted
- **AND** the posted journal uses `bigint` minor units and is read back with `trialBalance`

#### Scenario: Where later calls go

- **WHEN** a reader finishes Getting started
- **THEN** the page points at `core.api` for server-side calls and at the typed-client guide for a browser or another service

### Requirement: Mount the handler

The docs SHALL include a guide for mounting `core.handler` in the host's own server. The config module MUST default-export the core so `counterbook migrate --config` can load it. The guide MUST show the handler on Hono, on the Next.js App Router, and on a Node `http` server in the style of `examples/host-app/src/server.ts`. It MUST cover `basePath`, the `x-counterbook-organization` header, `resolveCallContext`, and the `Idempotency-Key` header, and MUST link to the idempotency guide instead of restating it. better-auth routing MUST be a link to the access-control guide, not a second copy of that setup. The guide MUST tell the host to run `core.idempotency.cleanup()` and `core.events.cleanup()` on a schedule, to set `statement_timeout` and `idle_in_transaction_session_timeout` on the application role, and to use `core.events.lag()` when async delivery stalls.

#### Scenario: Three mounts

- **WHEN** a reader opens the mounting guide
- **THEN** they see how to pass requests to `core.handler` from Hono, the Next.js App Router, and a Node `http` server
- **AND** each mount uses the same `basePath` and organization header

#### Scenario: Production housekeeping

- **WHEN** a reader looks for what to run after the server is listening
- **THEN** the guide shows scheduled cleanup of idempotency records and delivered events
- **AND** it names the two Postgres timeouts and `core.events.lag()`

### Requirement: First organization

The docs SHALL include a guide for the first organization. Sign-up and seeding MUST use a system actor. Later calls MUST use a user actor. The guide MUST show that the owner already holds every permission, then `addMember`, `createRole`, and `grant`. It MUST state that accounting calls fail with `ACCOUNTING_NOT_SET_UP` until `setup`, that the functional currency and its precision lock once anything is posted, and that a fiscal year is required before posting. A chart of accounts MUST be shown as either hand-built accounts or `applyCoaTemplate`, with a link to the accounting guide. Later calls MUST send `organizationId` on the call context or the `x-counterbook-organization` header.

#### Scenario: Seed then switch actor

- **WHEN** a reader follows the first-organization guide
- **THEN** organization creation and role seeding use a system actor
- **AND** the journal and later user actions use a user call context
- **AND** the owner is not granted a role before they can act

#### Scenario: Books are not ready until setup

- **WHEN** a reader looks up why an accounting call fails on a new organization
- **THEN** the guide names `ACCOUNTING_NOT_SET_UP` until `setup`
- **AND** it requires a fiscal year before posting
- **AND** it links to the accounting guide for a chart-of-accounts template

### Requirement: Which plugins to register

The docs SHALL include a guide that says which plugins to pass to `createCore` for each product area, using each plugin's declared `dependsOn`. Accounting requires ledger and party. Inventory requires ledger, accounting, and item, and therefore also party. Budget requires ledger and accounting, and therefore also party. Procurement requires ledger, accounting, party, item, inventory, and budget. Party, item, and ledger have no plugin dependency. The guide MUST state that `createCore` fails at startup with `CORE_CONFIG_INVALID` when a dependency is missing, and that platform is what checks calls. Without platform, the host MUST supply an authorizer. Tests MUST be pointed at `allowAllAuthorizer()` from `counterbook/test-utils`. The guide MUST link to the inventory, budget, and procurement package pages instead of rewriting those quick starts.

#### Scenario: A stock app registers the closure

- **WHEN** a reader wants stock
- **THEN** the guide tells them to register inventory together with item, ledger, accounting, and party

#### Scenario: A missing dependency fails closed

- **WHEN** a reader omits a plugin that another plugin depends on
- **THEN** the guide says `createCore` throws `CORE_CONFIG_INVALID` at startup

#### Scenario: Authorization is explicit

- **WHEN** a reader does not register platform
- **THEN** the guide says the host supplies an authorizer
- **AND** it points tests at `allowAllAuthorizer()` from `counterbook/test-utils`

### Requirement: Guides are discoverable and checked

Getting started, mounting, the first organization, and plugin registration MUST be the first four entries in the VitePress guides sidebar and in `docs/guides/README.md`. The root README documentation list MUST link to Getting started. Complete `ts` fences in the new guides MUST type-check with the existing snippet check against `docs/snippets/prelude.ts`. Fragments that cannot stand alone, including framework mounts, MUST be fenced as `ts no-check`. The new guides MUST cite `examples/host-app` as the full composition, and MUST say that `hostPlugins()` allows every call while `hostPluginsWithPlatform` is the path an integrator follows. The new guides MUST link to the existing access-control, accounting, client, and idempotency guides where those topics come up, and MUST NOT replace those pages.

#### Scenario: Sidebar order

- **WHEN** a reader opens the guides sidebar
- **THEN** Getting started, mounting, the first organization, and plugin registration appear before the existing topic guides

#### Scenario: Snippets compile

- **WHEN** the docs snippet check runs
- **THEN** every complete `ts` fence in the four new guides type-checks
- **AND** framework fragments are fenced `ts no-check`

#### Scenario: The example host is labeled

- **WHEN** a reader is sent to `examples/host-app`
- **THEN** the guide says `hostPlugins()` allows every call
- **AND** it says `hostPluginsWithPlatform` is the integrator path
