# Counter Book · ledger

The only place balances are written. Books of balanced, immutable transactions for money (`gl`),
stock quantities (`stock`) and budget commitments (`budget`), plus any book a consumer registers.
Guide: [Using the ledger](../../docs/guides/ledger.md).

## Quick start

```ts
import { createCore } from 'counterbook';
import type { ServiceContext } from 'counterbook';
import { ledger, ledgerRef } from 'counterbook/ledger';

declare const ctx: ServiceContext;

const core = createCore({ database, plugins: [ledger(), myPlugin()] });

// From another plugin's handler (an internal call, covered by the entry call's permission):
await ctx.plugin(ledgerRef).post({
  book: 'gl',
  reference: 'invoice:inv_1:post',
  effectiveDate: '2026-06-01',
  entries: [
    { account: 'ar:customer:cust_1', asset: 'USD/2', amount: 11_500n },
    { account: 'revenue:sales', asset: 'USD/2', amount: -10_000n },
    { account: 'tax:output', asset: 'USD/2', amount: -1_500n },
  ],
});
```

- Entries are signed and must sum to zero per asset. Amounts are integers in the asset's smallest
  unit (`USD/2` → cents); they travel as strings over HTTP.
- `reference` is unique per organization and book: the same request replays the original
  transaction; different content fails with `LEDGER_REFERENCE_REUSED`.
- Accounts are created on first use. Bounds come from `setAccount` or from address rules
  contributed to `ledger.accountRules`.

## Services

Mutations: `post`, `reverse`, `hold`, `commitHold`, `voidHold`, `correctMetadata`, `setAccount`,
`setMonitor`, `removeMonitor`, `rollup`.

Queries: `getTransaction`, `getTransactionByReference`, `listTransactions`, `listPostings`,
`getBalance`, `balances`, `getHold`, `listHolds`, `lag`, `verifyChain`.

`balances` accepts `groupDepth: n` (sum by the first `n` address segments, in SQL; rows carry the
truncated address) and `nonZero: true` (drop all-zero rows after grouping), alongside
`accountPrefix`, `asset`, `asOf` and `dimensions`. `listPostings` filters by `account` and/or
`accountPrefix` (matched literally) and pages with `after`.

## Extension points

| Point                  | Use                                                                    |
| ---------------------- | ---------------------------------------------------------------------- |
| `ledger.books`         | Register a book; optional hash chain, rollup dimensions, metadata Zod  |
| `ledger.accountRules`  | Bounds by address pattern (`stock:location:*:item:*` → `min: 0`)       |
| `ledger.postingGuards` | Veto any write (post, reverse, hold, commit, void, expiry) by throwing |

## Options

```ts
import { ledger } from 'counterbook/ledger';

ledger({
  books: { gl: { rollupDimensions: ['project'], hashChain: false } },
  autoRollup: true, // run the rollup worker after commits through the event dispatcher
});
```

## Benchmarks

`pnpm --filter counterbook/ledger bench` (set `COUNTERBOOK_BENCH_SECONDS`, default 15). Targets: at
least 500 postings/s on one hot account, and a trial balance over 1M postings in under 2 s.
`COUNTERBOOK_BENCH_ENFORCE=false` reports the numbers without failing on the targets; CI runs it that
way for 60 seconds in a separate job and writes the results to the job summary.
