# Counter Book

## 0.2.0

### Minor Changes

- fb09b2c: Postgres schemas now use the `cb_` prefix (`cb_core`, `cb_ledger`, and the rest) instead of `oc_`. Apply this on a new database. API keys still start with `oc_`.

## 0.1.0

First public release: core, platform (access control, scopes, API clients, approvals, PII
encryption), ledger, party, item, accounting, inventory, budget, procurement, the typed client,
test utilities and the `counterbook` CLI, in one package.
