# The typed client

`counterbook/client` calls Counter Book's HTTP endpoints from a browser, a mobile app or another
service, with the inputs and outputs typed from the plugins' own schemas. It has no runtime
dependencies and runs wherever `fetch` does.

## Set it up

Install the client, and the packages whose endpoints you call. Each package has a `/client`
subpath that holds only its endpoint list, so a browser bundle gets no server code.

```ts
import { createClient, isApiError } from 'counterbook/client';
import { accountingClient } from 'counterbook/accounting/client';
import { partyClient } from 'counterbook/party/client';

export const api = createClient({
  baseURL: '/api', // or 'https://erp.example.com/api'
  plugins: [accountingClient(), partyClient()],
  credentials: 'include', // send the better-auth session cookie
});
```

With the umbrella package, import from `counterbook/client` and
`counterbook/<package>/client` instead.

| Option        | What it does                                                                 |
| ------------- | ---------------------------------------------------------------------------- |
| `baseURL`     | Where the core's handler is mounted: an absolute URL or a path               |
| `plugins`     | The client plugins to include; each becomes `api.<pluginId>`                 |
| `fetch`       | Your own `fetch`, for retries, logging, or calling `core.handler` in process |
| `headers`     | Headers for every call; a function is called for every call                  |
| `credentials` | Passed to `fetch`, for cookies across origins                                |

## Call it

Each service that has an endpoint is a method, under its plugin's id:

```ts
import { createClient } from 'counterbook/client';
import { accountingClient } from 'counterbook/accounting/client';
import { partyClient } from 'counterbook/party/client';

const api = createClient({
  baseURL: '/api',
  plugins: [accountingClient(), partyClient()],
});

const accounts = await api.accounting.listAccounts({ type: 'asset', leavesOnly: true });
const party = await api.party.get({ partyId: '00000000-0000-4000-8000-000000000001' });
const supplier = await api.party.create(
  { kind: 'organization', displayName: 'Harbour', roles: [{ role: 'supplier' }] },
  { idempotencyKey: 'draft-harbour' },
);
```

A service with no endpoint is not in the client. When a service has both a `GET` and a `POST`
endpoint, the client uses the `POST`, so every input keeps its type.

Path parameters (`/party/parties/:partyId`) are taken from the input. A `GET` input goes in the
query string, so it must be flat: an object or an array there is refused before any request is
sent, with `CLIENT_INPUT_INVALID`.

## Amounts arrive as strings

Money, decimals and dates are strings in every output, as they are on the wire:

```ts
import { createClient } from 'counterbook/client';
import { ledgerClient } from 'counterbook/ledger/client';

const api = createClient({ baseURL: '/api', plugins: [ledgerClient()] });

const rows = await api.ledger.balances({ book: 'gl', asset: 'USD/2' });
const total = rows.reduce((sum, row) => sum + BigInt(row.posted), 0n);
```

Inputs take a `bigint` or a string for amounts, a string for decimals, and a `Date` or a string
for dates. The client serializes them.

## Errors

A call that the server refuses throws `ApiError`, with the server's `code`, `status`, `params`,
`message` (an English sentence, for logs and developers) and `i18nKey` (a translation key such as
`errors.PERIOD_CLOSED`, for text you show to users):

```ts
import { createClient, isApiError } from 'counterbook/client';
import { accountingClient } from 'counterbook/accounting/client';

declare function showPeriodClosed(params: Record<string, unknown>): void;

const api = createClient({ baseURL: '/api', plugins: [accountingClient()] });

try {
  await api.accounting.submitDocument({
    documentType: 'accounting.journal',
    id: '00000000-0000-4000-8000-000000000002',
  });
} catch (err) {
  if (isApiError(err, 'PERIOD_CLOSED')) showPeriodClosed(err.params);
  else throw err;
}
```

The client adds two codes of its own: `CLIENT_INPUT_INVALID` (the call was not sent) and
`CLIENT_RESPONSE_INVALID` (the answer was not Counter Book's JSON, for example a proxy's HTML page).
A network failure is not wrapped: the error that `fetch` threw reaches you unchanged.

## Retries and offline clients

The client never retries on its own, because a write sent twice without the same key could post
twice. To retry, pass your own `fetch`, and give the call an `idempotencyKey` that stays the same
across the attempts. See [Retries, offline clients and personal data](idempotency-and-pii.md).

## Callers

- **A user of your app:** better-auth's session cookie (`credentials: 'include'` across origins).
  Choose the organization with the `x-counterbook-organization` header when the user has more than
  one.
- **Another system:** an API key, ``headers: { authorization: `Bearer ${key}` }`` (see
  [Access control](access-control.md)).
- **A token that refreshes:** `headers: async () => ({ authorization: await token() })`.

## Your own plugin's client

A plugin outside this repository gets a typed client the same way. Keep its endpoint list in a
module with no runtime imports, use it in the plugin, and add a client module:

```ts
// endpoints.ts — no runtime imports, shared by the plugin and the client
import type { EndpointDefinition } from 'counterbook';

export const bookingEndpoints = [
  { method: 'POST', path: '/bookings', service: 'createBooking' },
  { method: 'GET', path: '/bookings/:id', service: 'getBooking' },
] as const satisfies readonly EndpointDefinition[];
```

```ts no-check
// client.ts
import { defineClientPlugin } from 'counterbook/client';
import type { ClientApiOf } from 'counterbook';
import { bookingEndpoints } from './endpoints.js';
import type { bookings } from './index.js';

export const bookingsClient = () =>
  defineClientPlugin<
    'bookings',
    ClientApiOf<NonNullable<ReturnType<typeof bookings>['services']>, typeof bookingEndpoints>
  >('bookings', bookingEndpoints);
```

The plugin uses `endpoints: bookingEndpoints`, so the plugin and its client cannot drift.
`examples/industry-plugin-example/src/client.ts` is a working example.

A `GET` endpoint receives its input as strings. Use `queryBoolean()` from `counterbook`
for a boolean there, and `integerInput()` and `dateInput()` for amounts and dates in any input,
so that the client's input types stay exact.
