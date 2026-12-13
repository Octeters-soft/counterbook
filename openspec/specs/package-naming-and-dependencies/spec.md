# package-naming-and-dependencies Specification

## Purpose

TBD - created by archiving change harden-access-and-api-surface. Update Purpose after archive.

## Requirements

### Requirement: PII values are bound to Counter Book, with legacy values readable

`aesGcmCipher` SHALL encrypt new values in format `v2.`, with additional authenticated data `counterbook-pii:v2:<organizationId>:<ref>`. It MUST decrypt values in format `v1.` with the additional authenticated data they were sealed with in 0.1 and 0.2, and values in format `v2.` with the new string. A `v1.` value MUST count as stale for `rekeyPii`, which MUST rewrite it as `v2.` even when its key id is current. `piiKeyStatus` MUST report how many stored values are in a stale format.

#### Scenario: New value

- **WHEN** personal data is stored with `aesGcmCipher`
- **THEN** the stored value starts with `v2.`
- **AND** it decrypts back to the original

#### Scenario: Value written by 0.2

- **WHEN** a value sealed by 0.2 (`v1.`, `opencore-pii:v1` binding) is read
- **THEN** it decrypts to the original

#### Scenario: Rekeying legacy values

- **WHEN** an organization has `v1.` values under the current key and `rekeyPii` is run until `remaining` is 0
- **THEN** every stored value starts with `v2.`
- **AND** `piiKeyStatus` reports no values in a stale format

### Requirement: No "opencore" in runtime names

No runtime code, generated identifier, or example file name in the packages or examples SHALL contain `opencore` or the `oc_` prefix, with two exceptions: the legacy `oc_` key pattern and the legacy `v1.` binding string. Test databases MUST be named with a `cb_` prefix. The host app's config module MUST be named `counterbook.config.ts`.

#### Scenario: Source sweep

- **WHEN** `packages/*/src` and `examples/*/src` are searched for `opencore` and for `oc_`
- **THEN** the only matches are the legacy key pattern and the legacy PII binding, each marked for removal at 1.0

### Requirement: The host's Drizzle is the only Drizzle

The published `counterbook` package SHALL declare `drizzle-orm` as a required peer dependency and MUST NOT list `drizzle-orm` or `pg` under `dependencies`. `pg` MAY appear only as an optional peer for `counterbook/test-utils`. The pack check MUST fail if this is not so.

#### Scenario: Packed manifest

- **WHEN** `pnpm check:pack` builds the package
- **THEN** its manifest has `drizzle-orm` in `peerDependencies` and not in `peerDependenciesMeta` as optional
- **AND** `dependencies` contains neither `drizzle-orm` nor `pg`

#### Scenario: Host install

- **WHEN** a host runs `pnpm add counterbook drizzle-orm pg` with a `drizzle-orm` version in the peer range
- **THEN** exactly one copy of `drizzle-orm` is installed
