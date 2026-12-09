# Counter Book · client

A typed client for Counter Book's HTTP endpoints. It has no runtime dependencies and no Node
built-ins, so it runs in browsers, Node 22+, Deno, Bun and React Native. Guide:
[The typed client](../../docs/guides/client.md).

## Quick start

```ts
import { createClient, isApiError } from 'counterbook/client';
import { ledgerClient } from 'counterbook/ledger/client';
import { partyClient } from 'counterbook/party/client';

const apiKey = process.env.COUNTERBOOK_API_KEY ?? '';
const api = createClient({
  baseURL: 'https://erp.example.com/api',
  plugins: [ledgerClient(), partyClient()],
  headers: { authorization: `Bearer ${apiKey}` },
});

const party = await api.party.get({ partyId: '00000000-0000-4000-8000-000000000001' });
const rows = await api.ledger.balances({ book: 'gl', asset: 'USD/2' }); // amounts are strings
```

## API

| Export                         | What it does                                                         |
| ------------------------------ | -------------------------------------------------------------------- |
| `createClient(options)`        | One namespace per plugin id, one method per service with an endpoint |
| `defineClientPlugin(id, list)` | Declares a plugin's client; used by each package's `/client` subpath |
| `ApiError`                     | Thrown for every refused call: `status`, `code`, `params`, `message` |
| `isApiError(err, code?)`       | Narrows an unknown error, optionally to one code                     |
| `CallOptions`                  | Per call: `idempotencyKey`, `signal`, `headers`                      |

The input and output types come from `ClientApiOf` in `counterbook`, as types only.
