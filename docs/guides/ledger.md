# Using the ledger

Every balance in Counter Book (money, stock, budget) lives in `counterbook/ledger`. This guide shows
how a plugin posts to it and extends it.

With `counterbook/accounting` installed, only accounting writes the `gl` book: plugins post GL
through accounting's posting rules instead (see [Accounting](accounting.md)), and the examples do
so. The snippets below show the ledger on its own, as a host without accounting uses it, or as any
plugin uses its own books.

## 1. Depend on the ledger and post through it

```ts
import { definePlugin, defineService } from 'counterbook';
import { ledgerRef, TransactionOutput } from 'counterbook/ledger';
import { z } from 'zod';

definePlugin({
  id: 'events-agency',
  version: '0.1.0',
  dependsOn: { ledger: '>=0.0.0' },
  services: {
    invoiceBooking: defineService({
      input: z.object({
        bookingId: z.string(),
        effectiveDate: z.string(),
        amount: z.bigint(),
      }),
      output: TransactionOutput,
      permission: 'events-agency.invoice',
      kind: 'mutation',
      async handler(input, ctx) {
        return ctx.plugin(ledgerRef).post({
          book: 'gl',
          reference: `events-agency:booking:${input.bookingId}:invoice`,
          effectiveDate: input.effectiveDate,
          entries: [
            { account: `ar:booking:${input.bookingId}`, asset: 'USD/2', amount: input.amount },
            { account: 'revenue:events', asset: 'USD/2', amount: -input.amount },
          ],
          metadata: { bookingId: input.bookingId },
        });
      },
    }),
  },
});
```

Rules of thumb:

- **One reference per business action.** Make it deterministic (`<plugin>:<entity>:<id>:<action>`)
  so a retried request replays instead of posting twice.
- **Signed entries.** Positive raises an account's balance, negative lowers it. Accounting maps
  debits to positive and credits to negative; the ledger never uses those words.
- **Never post outside the transaction.** The post joins the caller's database transaction, so
  the document and its ledger entries commit together.
- **Corrections are reversals.** `reverse({ transactionId, reference })` posts the negation and
  links both ways. A transaction can be reversed once.

## 2. Veto postings with a guard

```ts
import { contribute, defineError } from 'counterbook';
import { postingGuardsPoint } from 'counterbook/ledger';

const BookingPostingUnlinked = defineError<{ account: string }>('BOOKING_POSTING_UNLINKED', {
  status: 422,
});

contribute(postingGuardsPoint, {
  id: 'events-agency.booking-link',
  books: ['gl'],
  check: async (_ctx, proposal) => {
    for (const entry of [...proposal.posted, ...proposal.pending]) {
      if (entry.account.startsWith('ar:booking:') && proposal.metadata.bookingId === undefined) {
        throw new BookingPostingUnlinked({ account: entry.account });
      }
    }
  },
});
```

Guards run inside the transaction on every write path (`post`, `reverse`, `hold`, `commitHold`,
`voidHold`, `expireHold`), before anything is written. They may read, never write. Accounting
uses them for closed periods, account and dimension validation, and to keep other writers out of
`gl`.

## 3. Register a book or bound accounts

```ts
import { contribute } from 'counterbook';
import { accountRulesPoint, booksPoint } from 'counterbook/ledger';
import { z } from 'zod';

contribute(booksPoint, {
  id: 'examplestan-statistics',
  metadata: { transaction: z.object({ census: z.string() }) },
});
contribute(accountRulesPoint, {
  book: 'examplestan-statistics',
  pattern: 'headcount:region:*',
  bounds: { min: 0n },
});
```

- `*` matches one address segment, `**` the rest.
- Bounds limit the **available** balance (posted minus outgoing holds) on the way down and posted
  plus incoming holds on the way up. Bounded accounts are locked during the check, so parallel
  writers can never cross a bound. Unbounded accounts are never locked.
- A book can turn on `hashChain` (tamper evidence; serializes writes to that book) and list
  `rollupDimensions` (dimension keys with fast per-dimension balances). A key added later is
  rebuilt from the existing postings on the next `rollup`; until then those balances are read
  from the postings, so they stay exact.

## 4. Holds

```ts
const reference = 'budget:po:1:commit';
const effectiveDate = '2026-06-01';
const hold = await api.ledger.hold(
  {
    book: 'budget',
    reference,
    effectiveDate,
    entries: [
      { account: 'budget:commitment:materials', asset: 'USD/2', amount: -250n },
      { account: 'budget:available:materials', asset: 'USD/2', amount: 250n },
    ],
    expiresAt: '2026-07-01',
  },
  ctx,
);
await api.ledger.commitHold(
  {
    holdId: hold.id,
    reference: 'budget:po:1:bill',
    effectiveDate: '2026-06-15',
    amounts: { 'USD/2': 250n },
  },
  ctx,
);
await api.ledger.voidHold(
  { holdId: hold.id, reference: 'budget:po:1:cancel', effectiveDate: '2026-06-20' },
  ctx,
);
```

Use holds only for amounts that are genuinely pending (budget commitments, stock reservations).
Partial commits split the amount over the hold's entries so the result always balances. Expired
holds are released by the rollup worker. A commit must post at least one non-zero amount.

When a caller leaves a date out (`reverse` or `voidHold` without `effectiveDate`, and expiry),
the ledger asks the last `ledger.clock` contribution for today's date, and uses the UTC date if
there is none. Accounting contributes a clock that uses the organization's time zone. A retry of
an undated reversal replays even if the date has changed since the first call.

## 5. Balances

```ts
await api.ledger.getBalance(
  { book: 'gl', account: 'bank:main', asset: 'USD/2', asOf: '2026-06-30' },
  ctx,
);
await api.ledger.balances(
  { book: 'gl', accountPrefix: 'expense:', dimensions: { project: 'p1' } },
  ctx,
);
```

Balances are always exact: the rollup worker's per-day totals plus whatever it has not processed
yet. The worker only affects speed; `lag()` tells you how far behind it is. With `autoRollup` it
runs after commits; hosts can also call `rollup` on a timer.

Three read options keep reports small when addresses have many sub-addresses (open items under a
party under an account):

```ts
const id = 'acct_1';
const partyId = 'party_1';
await api.ledger.balances(
  { book: 'gl', accountPrefix: 'acct:', groupDepth: 2, asOf: '2026-06-30' },
  ctx,
);
await api.ledger.balances({ book: 'gl', accountPrefix: `acct:${id}:party:`, nonZero: true }, ctx);
await api.ledger.listPostings(
  { book: 'gl', accountPrefix: `acct:${id}:party:${partyId}`, limit: 100 },
  ctx,
);
```

- `groupDepth: n` sums by the first `n` colon-separated segments in SQL, so each row's `account`
  is the truncated address (`acct:<id>`) however many sub-addresses exist below it.
- `nonZero: true` drops rows whose posted and pending amounts are all zero, after grouping.
- Both combine with `accountPrefix`, `asset`, `asOf` and `dimensions`. `listPostings` takes
  `accountPrefix` instead of, or together with, `account`, and pages with `after` as before.
  Prefixes match literally (`_` and `%` are not wildcards).

## 6. Monitors

`setMonitor({ book, accountPrefix, asset, operator: 'gte' | 'lte', threshold })` emits
`ledger.balance.thresholdCrossed` once each time a balance crosses into the condition. Monitors
are evaluated after commit by the rollup worker; anything that must block a posting is a bound or
a guard.
