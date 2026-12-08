# Retries, offline clients and personal data

This guide is for host apps and plugin authors. It covers how a call is made safe to repeat, how
long that lasts, and how personal data is stored and erased.

## 1. Safe retries

Every mutation can be retried in two ways. Use both from a client that may lose its connection.

- **`Idempotency-Key` header.** The first call with a key runs and its response is stored. A
  later call with the same key and the same body gets the stored response and runs nothing. The
  same key with another body fails with `IDEMPOTENCY_KEY_REUSED` (409). A key belongs to one
  organization.
- **Client ids.** Every service that creates an entity takes an optional `id` (a UUID). Sending
  the same id with the same content returns the existing entity. The same id with other content
  fails with `CONFLICT` (409). A client id works without the header and never expires.

Queries run in read-only transactions, so a query can never change data. Every write goes
through a mutation, and so through the idempotency store and the audit.

## 2. Retention

Stored responses are kept for 30 days by default. Set `idempotency: { retentionMs }` in
`createCore` to change it. After that a key is forgotten, and a replay runs the call again, so a
client that may stay offline longer must also send client ids.

Expired records are only deleted when the host calls `core.idempotency.cleanup()`. The outbox
has the same: `core.events.cleanup()`, 7 days by default. Run both on a schedule. The host app
runs them hourly (`examples/host-app/src/server.ts`):

```ts
setInterval(
  () => {
    void core.idempotency.cleanup();
    void core.events.cleanup();
  },
  60 * 60 * 1000,
).unref();
```

## 3. Offline clients

A mobile client that queues work while offline should:

1. Generate the entity's `id` and an `Idempotency-Key` when the user acts, and store both with
   the queued call.
2. Send the queued calls in order once online, with the same id, key and body every time.
3. Treat `CONFLICT` or `IDEMPOTENCY_KEY_REUSED` as a bug in the client (the body changed), not
   as something to retry.
4. Treat `IDEMPOTENCY_RESPONSE_ERASED` (410) as done: the call ran, but its response showed
   personal data that has since been erased. Fetch the entity again if it is needed.

Change feeds and tombstones for syncing data down to a client are not built yet.

## 4. Personal data

Personal values never go into a plugin's own tables. They go into the PII store through
`ctx.pii`, which platform can encrypt (see [Encrypting personal data](pii-encryption.md)). A table
keeps only the ref.

- **Free text is not a PII field.** Descriptions and notes are stored as written. Do
  not put personal data in them. When an entity needs personal data that the plugin does not
  model, add a `pii` extension field.
- **Events, audit records and ledger metadata** carry ids, never personal values.

### `pii` extension fields

An extension field marked `pii: true` is stored only on an entity that has opted in:

```ts
import { definePlugin } from 'counterbook';

definePlugin({
  id: 'party',
  version: '0.1.0',
  extensibleEntities: [{ name: 'party', pii: true }],
});
```

Core refuses at startup a `pii` field on an entity that has not opted in
(`EXTENSION_FIELD_PII_UNSUPPORTED`), so nothing is dropped without notice. Today `party.party`
and the dummy core's `dummy.contact` opt in.

A plugin that opts an entity in stores the fields with `storeExtensionPii`, keeps the returned
refs in a `custom_fields_private` jsonb column, and reads them back with `readExtensionPii`:

```ts
import { readExtensionPii, storeExtensionPii } from 'counterbook';
import type { ServiceContext } from 'counterbook';

declare const ctx: ServiceContext;
declare const input: { customFields?: unknown };
declare const id: string;
declare const row: {
  customFields: Record<string, Record<string, unknown>>;
  customFieldsPrivate: Record<string, Record<string, string>>;
};

const { pii } = ctx.extensionFields.parse('dummy.contact', input.customFields ?? {});
const customFieldsPrivate = await storeExtensionPii(ctx, {
  subjectType: 'dummy.contact',
  subjectId: id,
  fieldPrefix: 'dummy.customFields',
  values: pii,
});
// later
const shown = await readExtensionPii(ctx, row.customFields, row.customFieldsPrivate);
```

Erased values are left out of what `readExtensionPii` returns.

## 5. Erasure

`ctx.pii.eraseSubject(subjectType, subjectId, { reason })` redacts every value of one subject
and returns how many it redacted. When that is more than zero it also:

- writes one row to the insert-only `oc_core.personal_data_erasure` (subject, reason, actor, count);
- emits `core.pii.erased` with the subject and the count, never the values;
- replaces the stored response of every idempotency record that put, replaced or read a value of
  the subject, so a replay of those keys fails with `IDEMPOTENCY_RESPONSE_ERASED`.

A second erasure of the same subject redacts nothing and leaves no trace. `ctx.pii.erase(refs)`
is for removing single values in an ordinary edit and writes no erasure record.

`party.erasePersonalData({ partyId, reason })` (permission `party.erase`) is the erasure of a
party. The party row stays, so documents, open items, statements and reports still resolve. The
party becomes inactive and refuses new personal data. A person is renamed `Erased party <code>`;
an organization keeps its name, and its contacts' personal data is erased. See the
[party guide](party.md#4-personal-data).

A plugin with its own personal data adds an erase service of the same shape, as the dummy core
does with `dummy.eraseContact`. The host app's erasure test (`examples/host-app/test/erasure.test.ts`)
scans every text and jsonb column after an erasure for the erased values; copy it to check a
new plugin.
