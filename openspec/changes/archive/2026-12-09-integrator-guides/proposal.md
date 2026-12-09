## Why

Someone installing Counter Book into their own app gets a dense README and a guide per plugin, but no path from an empty project to a posted journal behind their own login. The pieces exist (`createCore`, platform identity, migrations, the HTTP handler, the host app). They are not in the order an integrator follows.

## What Changes

- Add four guides under `docs/guides/`: Getting started, Mount it in your app, The first organization, and Which plugins to register.
- List those four first in the VitePress guides sidebar and in `docs/guides/README.md`.
- Point the root README documentation list at Getting started.
- Leave the existing topic guides as they are, and link to them instead of repeating them.
- Type-check every complete `ts` fence the same way the current guides are checked. Framework fragments stay `ts no-check`.

## Non-goals

- A "writing a plugin" guide, a "writing a country pack" guide, or task-shaped guides for inventory, budget, or procurement.
- Rewriting access control, accounting, the client, approvals, or PII guides.
- Any change to services, HTTP routes, schemas, or migrations.
- Publishing or deploying the docs site.

## Capabilities

### New Capabilities

- `integrator-guides`: The four guides an integrator follows from `pnpm add counterbook` to a posted journal behind their own login, including how the HTTP handler is mounted, how the first organization is seeded, and which plugins to register.

### Modified Capabilities

## Impact

- Docs only: `docs/guides/getting-started.md`, `docs/guides/mounting.md`, `docs/guides/first-organization.md`, `docs/guides/plugins.md`, `docs/guides/README.md`, `docs/.vitepress/config.mts`, and the documentation list in the root `README.md`.
- `docs/scripts/check-snippets.mjs` already picks up new guides. No new tooling.
- No runtime, API, schema, or migration changes.
