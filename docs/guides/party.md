# Parties

`counterbook/party` keeps one record per person or organization. A company that is both a
customer and a supplier is one party with two roles, one set of contacts and one tax identifier.
The examples below mirror `examples/country-pack-example` and
`examples/industry-plugin-example`, which `examples/host-app/test/party.test.ts` runs over
HTTP.

## 1. Register a role

```ts
import { contribute } from 'counterbook';
import { rolesPoint } from 'counterbook/party';
import { z } from 'zod';

contribute(rolesPoint, {
  id: 'venue',
  terms: z
    .object({ capacity: z.number().int().positive(), indoor: z.boolean().default(true) })
    .strict(),
});
```

Built in: `customer` (`paymentTermsDays`, `creditLimit` in minor units as a string),
`supplier`, `employee` (payee for payments and, later, payroll) and `bank`. Terms are data;
consumers enforce them (accounting enforces credit limits).

## 2. Declare identifier and payout types (country packs)

```ts
import { contribute } from 'counterbook';
import { identifierTypesPoint, payoutMethodTypesPoint } from 'counterbook/party';
import { z } from 'zod';

function examplestanTaxNumberProblem(value: string): string | undefined {
  return /^\d{9}$/.test(value) ? undefined : 'examplestan.tin_invalid';
}

const mobileWallet = z.object({ provider: z.string(), msisdn: z.string() });

contribute(identifierTypesPoint, {
  id: 'examplestan-tin',
  country: 'XS',
  unique: true,
  normalize: (value) => value.replace(/[\s-]/g, ''),
  validate: examplestanTaxNumberProblem,
});
contribute(payoutMethodTypesPoint, {
  id: 'examplestan-mobile-wallet',
  details: mobileWallet,
  mask: (details) => {
    const d = mobileWallet.parse(details);
    return `${d.provider} ••••${d.msisdn.slice(-4)}`;
  },
});
```

- `unique` identifiers are unique per organization, checked under a lock.
- Identifiers of persons, and types marked `personal`, go to the PII store and are found by an
  exact-match hash (`findByTaxIdentifier`).
- Payout details always go to the PII store; lists show only the masked label.

## 3. Validate and protect

```ts
import { contribute } from 'counterbook';
import { PartyIdentifierInvalid, referenceChecksPoint, validatorsPoint } from 'counterbook/party';

contribute(validatorsPoint, {
  id: 'examplestan.supplier-tin',
  check: async (_ctx, { party }) => {
    if (
      party.roles.some((r) => r.role === 'supplier') &&
      !party.taxIdentifierTypes.includes('examplestan-tin')
    ) {
      throw new PartyIdentifierInvalid({
        type: 'examplestan-tin',
        reason: 'examplestan.supplier_tin_required',
      });
    }
  },
});
contribute(referenceChecksPoint, {
  id: 'accounting.open-documents',
  isReferenced: (_ctx, _partyId, _role) => Promise.resolve(false),
});
```

Validators see the party after the change, inside the transaction, so `create` can carry roles
and identifiers together. Reference checks stop `removeRole` and `delete` while other plugins
still point at the party.

## 4. Personal data

Party never writes personal values into its own tables: they go through `ctx.pii` (core), which
platform will later encrypt. The display name stays plain because every list and statement
shows it; use initials or a nickname for people who need it.

`erasePersonalData({ partyId, reason })` (permission `party.erase`) erases a party's personal
data while it is still referenced. The row stays, so documents, open items, statements and
reports still resolve. The party becomes inactive and refuses new personal data or reactivation
(`PARTY_ERASED`). A person is also renamed `Erased party <code>` and loses their free-text
notes. An organization keeps its name; its contacts' personal data is erased. `get` then shows
`erased: true` and `{ erased: true }` in place of each redacted value. Retries, retention and
erasure in general are in [Retries, offline clients and personal data](idempotency-and-pii.md).
