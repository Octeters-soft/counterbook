// SPDX-License-Identifier: MIT
// What the guides take as given: a host with every v0.1 plugin, a caller, a
// database, the reader's own plugin. Each name is typed from the real packages, so a guide that calls a service with the
// wrong input, or one that does not exist, fails the check. A guide block that declares one of
// these names itself shadows it.
import type {
  CallContext,
  DatabaseAdapter,
  PluginDefinition,
  ServiceDefinition,
} from 'counterbook';
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { budget } from 'counterbook/budget';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import type { IdentityProvider } from 'counterbook/platform';
import { platform } from 'counterbook/platform';
import { procurement } from 'counterbook/procurement';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';

function host(identity: IdentityProvider) {
  return createCore({
    database: undefined as never,
    plugins: [
      platform({ identity }),
      ledger(),
      party(),
      item(),
      accounting(),
      inventory(),
      budget(),
      procurement(),
    ],
  });
}

// A value use, so `core`'s type stays this function's return type. Not one of the guide globals.
export const documentedHost = host;

declare global {
  /** The host's core, with every v0.1 plugin. */
  const core: ReturnType<typeof host>;
  /** `core.api`. */
  const api: ReturnType<typeof host>['api'];
  /** Who is calling, and in which organization. */
  const ctx: CallContext;
  /** The host's identity provider. */
  const identity: IdentityProvider;
  /** The host's Drizzle database and its pool. */
  const db: NodePgDatabase;
  const pool: pg.Pool;
  /** The same database as `createCore` takes it: `drizzleAdapter(db)`. */
  const database: DatabaseAdapter;
  /** Your own plugin, the one that calls counterbook (its id is `my`, with one service). */
  function myPlugin(): PluginDefinition<'my', { doThing: ServiceDefinition }>;
  /** Your login: the user id behind a request, or null. */
  function myUserFromRequest(request: Request): Promise<string | null>;
}
