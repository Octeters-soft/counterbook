## Context

The root README already sketches install, `createCore`, one journal, the fetch handler, and the typed client. Topic guides cover the ledger, parties, accounting, items, access control, the client, approvals, idempotency, and PII. `docs/guides/README.md` still lists getting started as planned. Package READMEs for inventory, budget, and procurement have quick starts and are already on the site as `/packages/…`.

`examples/host-app` is the only full composition: plugin list, a Node server around `core.handler`, better-auth in tests, and hourly cleanup. `hostPlugins()` installs `allowAllAuthorizer()`. `hostPluginsWithPlatform` is the checked path.

Guide `ts` fences are type-checked by `docs/scripts/check-snippets.mjs` against `docs/snippets/prelude.ts`, which already declares `core`, `api`, `ctx`, `identity`, `db`, `pool`, and `database`. The VitePress sidebar is the `guides` array in `docs/.vitepress/config.mts`.

Declared `dependsOn` today:

| Plugin                        | Declares                                           |
| ----------------------------- | -------------------------------------------------- |
| ledger, party, item, platform | nothing                                            |
| accounting                    | ledger, party                                      |
| budget                        | ledger, accounting                                 |
| inventory                     | ledger, accounting, item                           |
| procurement                   | ledger, accounting, party, item, inventory, budget |

Accounting's party dependency means a core of platform, ledger, and accounting does not start.

## Goals / Non-Goals

**Goals:**

- Four task-shaped guides, in the order an integrator actually works: boot, mount, first organization, choose plugins.
- Each page does one job and links to the existing guide or package page for the rest.
- Snippets that claim to be complete TypeScript compile as a consumer import.

**Non-Goals:**

- Writing a plugin, writing a country pack, or new task guides for inventory, budget, or procurement.
- Rewriting access control, accounting, the client, approvals, or PII.
- Changing services, HTTP routes, schemas, or migrations.
- Publishing the docs site.

## Decisions

1. **Four pages, not one long walkthrough.** Getting started stops when `trialBalance` returns. Mounting does not re-explain roles. The first organization does not re-explain journals. Plugin choice is a table, not a feature tour. One page would bury the mount and the dependency rules under the journal example.

2. **Getting started registers `party()` as well as platform, ledger, and accounting.** `accounting` declares `dependsOn: { ledger, party }`. Omitting party makes `createCore` throw `CORE_CONFIG_INVALID`, so a "smallest" core that leaves it out does not run. Party is not set up in that guide beyond being registered. The first customer still belongs in the parties guide.

3. **Document the dependency closure, not only the direct `dependsOn`.** Inventory does not list party, but it lists accounting, and accounting lists party. The plugins guide tells the reader the set they must pass to `createCore`. Direct edges stay visible so a missing name matches the error.

4. **Link, do not copy.** better-auth setup stays in `docs/guides/access-control.md`. Charts of accounts and `applyCoaTemplate` stay in `docs/guides/accounting.md`. The browser client stays in `docs/guides/client.md`. Idempotency stays in `docs/guides/idempotency-and-pii.md`. Inventory, budget, and procurement stay on their package pages. The new pages name the call or the header and send the reader on.

5. **Cite the host app, and say which plugin list is the example.** `examples/host-app/src/server.ts` is the Node mount and the cleanup interval. The guides say `hostPlugins()` allows every call and that integrators follow `hostPluginsWithPlatform`. Otherwise a reader copies the demo authorizer into production.

6. **Keep the snippet checker.** New files under `docs/guides/` are already inputs to `check-snippets.mjs`. Complete samples are fenced `ts` and may rely on the prelude globals. Hono and Next.js mounts are `ts no-check`, matching the root README. No new checker config.

7. **Sidebar order is the reading order.** Prepend `getting-started`, `mounting`, `first-organization`, and `plugins` to the `guides` array in `docs/.vitepress/config.mts`, and put the same four links first in `docs/guides/README.md`. Add Getting started to the documentation list in the root README. Do not add a second nav group.

## Risks / Trade-offs

- [A guide snippet drifts from a renamed service] → The snippet check fails the docs package typecheck. Keep samples on prelude globals and real imports.
- [Readers treat `hostPlugins()` as production] → Every pointer to the host app says that list allows every call.
- [Accounting's party dependency surprises readers who only wanted a journal] → Getting started registers party and says why in one sentence, without a party tutorial.
- [The dependency table goes stale when a plugin adds `dependsOn`] → The table is the closure of the declarations in each package's `definePlugin`. The apply step reads those declarations rather than copying this design if they have changed.

## Migration Plan

Docs only. No data migration and no release step beyond the normal docs build. Removing the four files and the sidebar entries rolls the change back. Existing guide URLs stay where they are.

## Open Questions

None. Scope is the four guides and the nav links.
