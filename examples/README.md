# Examples

Private workspace packages that show how Counter Book is extended. They are built and tested in CI
and grow with the project.

| Package                                               | What it shows                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`dummy-core`](dummy-core/)                           | A tiny test-only "core" plugin: one table (`cb_dummy.contact`), an extension point, an extensible entity, an event and endpoints                                                                                                                                                            |
| [`industry-plugin-example`](industry-plugin-example/) | A fake events agency: its own schema with foreign keys to the core, party and accounting tables, a typed internal call, before/after hooks, sync and async listeners, an extension field, bookings invoiced as sales invoices, an event posting rule, a submission check and a ledger guard |
| [`country-pack-example`](country-pack-example/)       | "Examplestan": contributions to the core's, party's and ledger's extension points, extension fields (one PII), a chart of accounts, and fake sales tax and withholding providers. All values are invented                                                                                   |
| [`host-app`](host-app/)                               | Composes everything, runs the end-to-end tests, and mounts `core.handler` on a Node server                                                                                                                                                                                                  |

`dummy-core` is its own package, not part of `host-app`, so that the industry plugin can depend
on it without a dependency cycle.

Run the host app against a local Postgres:

```sh
cd examples/host-app
DATABASE_URL=postgres://... pnpm migrate
DATABASE_URL=postgres://... pnpm start
```
