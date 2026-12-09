# Counter Book · test-utils

Test helpers for Counter Book plugin authors. Test code only: never import it from
production code.

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { globalSetup: ['counterbook/test-utils/global-setup'] } });
```

The global setup starts PostgreSQL 16 with Testcontainers once per run (Docker required). Set
`COUNTERBOOK_TEST_DATABASE_URL` to use an existing server instead.

```ts
import { allowAllAuthorizer, createTestCore, testCallContext } from 'counterbook/test-utils';

const t = await createTestCore({ plugins: [myPlugin(), allowAllAuthorizer()] });
const out = await t.core.api.my.doThing({}, testCallContext());
await t.core.events.drain(); // deliver async events deterministically
await t.close();
```

- `createTestCore` gives each call its own database, cloned from a template that is migrated
  once per plugin set and migration content.
- `allowAllAuthorizer()` / `testAuthorizer(fn)`: authorizer plugins for tests.
- `testCallContext()`, `testUser()`, `testOrganizationId()`, `systemActor()`: factories.

## Tenant isolation suite

`counterbook/test-utils/isolation` checks that no service lets one organization read, change or
point at another's data. It needs `counterbook/platform` installed.

```ts
import type { Actor, Core } from 'counterbook';
import type pg from 'pg';
import { platformIsolationCases } from 'counterbook/platform/testing';
import {
  coreGlobalTables,
  organizationColumnCheck,
  tenantIsolationSweep,
} from 'counterbook/test-utils/isolation';
import type { IsolationCases } from 'counterbook/test-utils/isolation';
import { expect } from 'vitest';

declare const t: { core: Core; pool: pg.Pool };
declare const organizationId: string;
declare const owner: Actor;
declare const myCases: IsolationCases;

const report = await tenantIsolationSweep({
  core: t.core,
  pool: t.pool,
  organization: async (_label) => ({ organizationId, actor: owner }), // a new org and its owner
  seed: async (_a) => {
    /* build a realistic organization A through the API */
  },
  cases: { ...platformIsolationCases, ...myCases },
});
expect(report.failures).toEqual([]);
// Every cb_* table has organization_id, except core's own and any you list with a reason.
expect(await organizationColumnCheck(t.pool, coreGlobalTables)).toEqual([]);
```

For every service, B's owner and B's API client holding `*` call it with an input generated
from its Zod schema and filled with A's ids. The report fails a service when:

- **unchanged:** any of A's rows changed;
- **returned:** the response carries one of A's ids that B did not send;
- **replayed:** a create with A's id succeeded without writing a row in B (A's entity came back);
- **linked:** after the sweep, a reference column (`*_id`, `*_ids`) of B's rows holds an A id;
- **coverage:** B's owner never reached the handler (`VALIDATION_FAILED`, or `FORBIDDEN` for a
  system-only service). Add a case: `input: (a) => …` built from `a.id('table')`, or
  `exempt: 'reason'`;
- **crossScope:** a declared `crossScope` case let an API client holding the permission at one
  scope act outside it.

Write cases per plugin with `isolationCases(pluginId, { service: case })`.

What it does not see, so keep writing tests for these by hand:

- **Existence answers.** A query that returns `true` or a count for A's id leaks without an id
  in the answer. A review found one (`hasProfile` in the industry example).
- **Ids B could not have.** Inputs use A's ids from the seed; a row the seed did not create is
  not aimed at.
- **Branches past the first error.** One input per service, so a check deeper in the handler
  than the first refusal is not reached. Give a case when it matters.
