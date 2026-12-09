# Counter Book · party

One record per real-world person or organization, with roles: customers, suppliers,
employees-as-payees, banks, and roles other plugins register. Contacts, addresses, tax
identifiers and payout methods whose types come from country packs. Party stores no balances;
accounting owns those. Guide: [Parties](../../docs/guides/party.md).

## Quick start

```ts
import { createCore } from 'counterbook';
import type { ServiceContext } from 'counterbook';
import { party, partyRef } from 'counterbook/party';

declare const ctx: ServiceContext;

const core = createCore({ database, plugins: [party(), myPlugin()] });

const acme = await ctx.plugin(partyRef).create({
  kind: 'organization',
  displayName: 'Acme Trading',
  roles: [{ role: 'customer', terms: { paymentTermsDays: 30, creditLimit: '500000' } }],
  addresses: [{ purpose: 'billing', lines: ['1 Main St'], country: 'XS' }],
});
```

- Codes come from core's numbering series `party.code` (`P-00001`; `party({ codeFormat })`
  changes it). Pass `code` to set your own.
- Personal data (a person's legal name and addresses, every contact's name, email and phone,
  personal tax identifiers, all payout details) is stored through core's PII store, never in
  `cb_party`. Reading it needs `party.readPersonal`; without it the values are `null` and
  `personalDataHidden` is `true`.
- Updates take the `version` you read (`PARTY_VERSION_CONFLICT` otherwise).
- `erasePersonalData({ partyId, reason })` (permission `party.erase`) erases all of a party's
  personal data, including `pii` extension fields, even while documents and postings still point
  at it. The row stays as a tombstone: a person is renamed `Erased party <code>` and loses its
  notes, an organization keeps its name, and both become `inactive`. `get` then returns
  `erased: true` and `{ erased: true }` in place of each redacted value. An erased party takes no
  new personal data and cannot be reactivated (`PARTY_ERASED`).

## Services

Mutations: `create`, `update`, `setStatus`, `addRole`, `updateRole`, `removeRole`, `addContact`,
`updateContact`, `removeContact`, `addAddress`, `removeAddress`, `addTaxIdentifier`,
`removeTaxIdentifier`, `addPayoutMethod`, `deactivatePayoutMethod`, `delete`,
`erasePersonalData`.

Queries: `get`, `getMany`, `list` (role, status, name or code prefix, cursor), `findByTaxIdentifier`.

Permissions: `party.read`, `party.readPersonal`, `party.write`, `party.configure`,
`party.erase`.

## Extension points

| Point                     | Use                                                                       |
| ------------------------- | ------------------------------------------------------------------------- |
| `party.roles`             | Register a role and the Zod schema of its `terms`                         |
| `party.identifierTypes`   | Tax or national identifier types: normalize, validate, unique, personal   |
| `party.payoutMethodTypes` | Payout details schema and the masked label shown in lists                 |
| `party.validators`        | Veto any change by throwing (for example, "local suppliers need a TIN")   |
| `party.referenceChecks`   | Report that a party or role is in use, so it cannot be removed or deleted |
