# Encrypting personal data

Personal data (tax identifiers, contact details, PII extension fields) lives in core's PII store,
`cb_core.personal_data`, and entities keep only a reference to it. Platform encrypts that store with
AES-256-GCM. For retries, erasure and the store itself, see
[Retries, offline clients and personal data](idempotency-and-pii.md).

## Turn it on

```ts
import { aesGcmCipher, platform } from 'counterbook/platform';

platform({
  identity,
  pii: {
    cipher: aesGcmCipher({
      keys: { k2026a: process.env.PII_KEY_2026A! },
      current: 'k2026a',
      search: { keys: { s1: process.env.PII_SEARCH_KEY_1! }, current: 's1' },
    }),
  },
});
```

- Each key is 32 random bytes, given as base64 (`openssl rand -base64 32`) or as bytes. Key ids
  are lowercase letters, digits and dashes.
- Keep the keys in your secrets store. Counter Book never writes them to the database or logs.
- **Losing a key loses every value encrypted with it.** Back the keys up like the database.
- In production (`NODE_ENV=production`), platform refuses to start without a cipher. Where the
  data is not real (a demo), pass `pii: { allowPlaintext: true }`.

## What is stored

- `encrypted_value`: `v2.` and the IV, the encrypted value and its tag. A fresh IV per value.
- `key_id`: the key that encrypted it.
- `lookup_hash` (for searchable fields such as tax identifiers): `<searchKeyId>:<HMAC-SHA256>`.
  Exact-match search (`findByTaxIdentifier`) keeps working without decrypting every row; there
  is no partial or fuzzy search over personal data.
- Each value is bound to its organization and row: an encrypted value copied to another row does not
  decrypt (`PII_DECRYPT_FAILED`).

## An existing database

Rows written before encryption was on have `key_id = 'plaintext'`. They are still read, and
still found by search, after you turn the cipher on. Then encrypt them:

```ts
let left = 1;
while (left > 0) {
  ({ remaining: left } = await api.platform.rekeyPii({ limit: 500 }, ctx));
}
```

`rekeyPii` works per organization, in batches, and is safe while the application writes (it
skips rows other transactions hold). `piiKeyStatus` shows how many values each key holds.

## Values written by 0.1 and 0.2

0.1 and 0.2 stored values in format `v1.`, bound to the project's old name. They are still read.
`piiKeyStatus` counts them as `staleFormat`, and `rekeyPii` rewrites them as `v2.` even under
the current key. Run it until `staleFormat` is 0 in every organization: `v1.` stops being read
in 1.0. 0.3 writes every new value as `v2.`, which 0.2 cannot read, so replace every instance
at once and don't roll back to 0.2 without restoring a backup.

## Rotate a key

1. Add the new key to `keys` and make it `current`. Keep the old key in `keys`.
2. Run `rekeyPii` for every organization until `remaining` is 0.
3. Check `piiKeyStatus`: when no organization has values under the old key, remove it.

Search keys rotate the same way, under `search`. Search tries every key in `search.keys` until
the rekey is done. Both permissions (`platform.pii.manage`) may be held by an API key, so a
scheduled job can run the rekey.

Erasure is unchanged: an erased value has no encrypted value and no hash, whatever the key.
