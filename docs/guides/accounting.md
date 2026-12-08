# Accounting

`counterbook/accounting` turns the ledger's `gl` book into a general ledger: accounts, periods,
vouchers and reports. This guide shows how a host sets it up and how a plugin posts through it.
The code mirrors `examples/country-pack-example` and `examples/industry-plugin-example`, which
`examples/host-app/test/ledger.test.ts`, `accounting.test.ts` and `trade.test.ts` run
over HTTP.

## 1. Set up an organization

```ts
const api = core.api.accounting;
await api.setup(
  {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  },
  ctx,
);
await api.createFiscalYear({ code: 'FY26', startDate: '2026-01-01', layout: 'monthly' }, ctx);
await api.applyCoaTemplate({ templateId: 'examplestan-standard' }, ctx);
```

- Every other service fails with `ACCOUNTING_NOT_SET_UP` until `setup` ran. The functional
  currency and its precision lock once anything is posted.
- Fiscal years are monthly or custom (`{ periods: [{ endDate }] }`) and must be contiguous.
- A template is applied once per organization; applying it again replays.

## 2. Contribute a chart of accounts (country packs)

```ts
import { coaTemplatesPoint } from 'counterbook/accounting';
import { contribute } from 'counterbook';

contribute(coaTemplatesPoint, {
  id: 'examplestan-standard',
  label: 'Examplestan standard chart of accounts',
  accounts: [
    { key: 'assets', code: '1000', name: 'Assets', type: 'asset', isGroup: true },
    {
      key: 'bank',
      code: '1010',
      name: 'Bank',
      type: 'asset',
      subtype: 'bank',
      parentKey: 'assets',
    },
    // ...
  ],
  mappings: { 'ar.default': 'receivables', retainedEarnings: 'retained' },
});
```

Leaf accounts need a subtype; the subtype decides what the account may be used for (a party
ledger, a contra account, the single retained-earnings account). Mapping keys name a role
(`ar.default`, `events-agency.revenue`) so posting rules never hard-code account codes.

## 3. Post from your plugin

The simplest way is to create an accounting document. The events agency invoices a booking as a
sales invoice and keeps its id:

```ts no-check
const accounting = ctx.plugin(accountingRef);
const draft = await accounting.createSalesInvoice({
  partyId: booking.partyId,
  documentDate: input.effectiveDate,
  currency: settings.functionalCurrency,
  dimensions: { booking: booking.id },
  source: { type: 'events-agency.booking', id: booking.id },
  lines: [{ description: booking.title, amount, account: { mapping: 'events-agency.revenue' } }],
});
await ctx.tx
  .update(bookingTable)
  .set({ invoiceId: draft.id })
  .where(eq(bookingTable.id, booking.id));
return accounting.submitDocument({ documentType: 'accounting.salesInvoice', id: draft.id });
```

For anything that is not a document, contribute a **posting rule**. The agency's rule runs on
its own event when a client forfeits a deposit:

```ts
import { definePostingRule } from 'counterbook/accounting';
import { defineEvent } from 'counterbook';
import { z } from 'zod';

export const depositForfeited = defineEvent({
  type: 'events-agency.booking.depositForfeited',
  version: 1,
  schema: z.object({
    bookingId: z.string(),
    partyId: z.string(),
    receiptId: z.string(),
    amount: z.string(),
    date: z.string(),
  }),
});
export type DepositForfeited = z.output<typeof depositForfeited.schema>;

export const forfeitDepositRule = definePostingRule<DepositForfeited>({
  id: 'events-agency.forfeitDeposit',
  source: depositForfeited, // an event, or a source type string for postFromSource
  reference: (p) => `${p.bookingId}:forfeit:${p.receiptId}`,
  build: (_ctx, p) =>
    Promise.resolve({
      postingDate: p.date,
      dimensions: { booking: p.bookingId },
      source: { type: 'events-agency.booking', id: p.bookingId },
      lines: [
        {
          account: { mapping: 'advance.received' },
          amount: BigInt(p.amount),
          party: { id: p.partyId, openItem: { side: 'cr', documentId: p.receiptId } },
        },
        { account: { mapping: 'events-agency.forfeitedDeposits' }, amount: -BigInt(p.amount) },
      ],
    }),
});
```

- Contribute the rule to `accounting.postingRules` and the keys to `accounting.mappingKeys`; the
  host maps each key to an account (`setDefaultAccount`).
- A rule whose `source` is an event runs in the emitting transaction; a failure rolls the
  emitting call back. `postFromSource({ source, sourceId, payload })` runs a rule on demand.
- The ledger reference is `accounting:rule:<ruleId>:<reference>`, so a retry replays the
  original posting and changed content fails with `ACCOUNTING_ALREADY_POSTED`.
- `postJournal({ reference, postingDate, source, lines })` posts lines you built yourself.

## 4. Dimensions

Data dimensions are defined at runtime (`defineDimension`, `upsertDimensionValue`); code
dimensions come from `accounting.dimensions` with a `validate` function (the industry plugin's
`booking`, checked against its table). `setAccountDimensionRequirement` makes a key required or
forbidden on an account and its children. Every `gl` posting is checked by accounting's guard,
whoever built it.

## 5. Vouchers and periods

- `createJournal` (kinds `journal`, `contra`, `adjustment`) → `submitDocument` → posted, or held
  by an `accounting.submissionChecks` contribution until `resumeSubmission`. A before hook on
  `accounting.submitDocument` vetoes by throwing.
- `closePeriod` moves a period to `softClosed` (only adjustments by holders of
  `accounting.period.adjust`) or `hardClosed` (nothing; `PERIOD_CLOSED`). Periods close in order.
- `maxFutureDays` and `backdateLimitDays` in the settings limit posting dates;
  `accounting.backdate` overrides the latter.

## 6. Receivables and payables

- **Trade documents:** `createSalesInvoice`, `createPurchaseBill`, `createCreditNote` and
  `createDebitNote` (`side: 'sales' | 'purchase'`) create drafts; `submitDocument` numbers and
  posts them (`SI-FY26-00001`, `PB-…`, `SCN-…`). Each posted document is an open item on its
  control account (`ar.default` / `ap.default` unless given), so its outstanding amount is a
  ledger balance (`documentOutstanding`).
- **Taxes:** set `taxProviderId` (and `withholdingProviderId`) in `setup`. The provider gets each
  line's `taxCategory` and the party's tax identifiers and returns tax lines with their accounts;
  accounting stores the result and its version on the document. Without a provider, pass
  `taxLines`. A country pack contributes providers to `accounting.taxProviders` and
  `accounting.withholdingProviders`, as `examplestan-sales-tax` does.
- **Payments:** `createPayment({ direction: 'in' | 'out', method, account, amount, allocations })`
  settles documents at posting; what is left goes on account (the party's bare address), or to
  an advance open item with `purpose: 'advance'`. `writeOff` closes a small difference.
- **Allocation:** `allocate({ from: { documentId } | { partyAccount }, to: { documentId }, amount,
date })` applies an on-account balance, a credit note or an advance later; `unallocate`
  reverses it. Reversing a payment reverses its later allocations too.
- **Credit limit:** with `creditLimitPolicy: 'block'`, a sales invoice that takes a customer past
  the `creditLimit` in its party terms fails with `ACCOUNTING_CREDIT_LIMIT_EXCEEDED` unless the
  caller holds `accounting.creditLimit.override`; `warn` posts and emits an event.
- **Statements and ageing:** `partyStatement` pages with the `next` cursor and can hide
  allocations; `ageing` needs your `buckets` (for example `[0, 30, 60, 90]`) and reports
  retention, advances and unapplied amounts in their own columns.

## 7. Reports

`trialBalance` (as of a date or for a range), `generalLedger`, `profitAndLoss` (several periods)
and `balanceSheet` (several dates, with current-year and prior-year earnings). All take
`dimensions` to filter; the trial balance and P&L also take `groupBy: { key }` for one row set or
column per value plus a remainder. Amounts are in natural sign: positive is the account's normal side.

## 8. Bank, cheques and reconciliation

- `createBankAccount` registers a chart account of subtype `bank` against a party in the `bank`
  role. Cheques on that account post through `cheque.inHand` / `cheque.issued` when
  `chequeClearing` is true, and straight to the bank when it is false. A cheque whose account
  has no bank register keeps the clearing posting and no cheque row.
- A cheque dated after the payment's posting date stays `pending` and posts nothing until
  `matureCheques({ asOf })`, which posts it dated the cheque date. `transitionCheque` moves it
  through presented, deposited, cleared, bounced, returned or cancelled. Clearing posts the bank
  against the clearing account. Bounce, return and cancel reverse the payment.
- `importBankStatement` takes lines that are already parsed. A country pack contributes parsers
  to `accounting.statementParsers`; the Examplestan pack reads a CSV with the header
  `date,amount,description,reference,counterparty,externalId`. `suggestMatches`, `match` and
  `unmatch` tie lines to bank postings. Matching a cheque's clearing posting clears the cheque.
  `createFromStatementLine` posts a charge or receipt of interest and matches it.
  `finalizeReconciliation` checks the book against the statement and freezes those matches.

## 9. Petty cash, guarantees, retention and advances

- `createPettyCashFund` opens a cash account for an employee custodian, bounds it at zero, and
  transfers the imprest from the bank. `postPettyCash` spends it (expenses debit, the fund
  credits). `replenishFund` tops it back up to the imprest, `changeImprest` moves the difference,
  and `closeFund` returns whatever is left. Spending past the cash on hand is rejected by the
  ledger bound.
- `createGuarantee` records a bid, performance, advance or retention guarantee (or a type a
  country pack contributes) and posts any cash margin. `scanGuarantees({ asOf })` emits one
  expiring event per alert threshold, then marks the guarantee expired on its expiry date.
  `renewGuarantee`, `releaseGuarantee`, `invokeGuarantee` and `cancelGuarantee` move it on.
  Invoking posts the call against the margin and the bank unless the caller supplies the lines.
- `setRetentionSchedule` lists when retained money comes back. `releaseRetention` posts that
  return as its own document: the open item moves from the retention account onto a new
  receivable or payable. `setAdvancePaymentSchedule` says how an advance should be recovered, and
  `proposeAdvanceRecoveries` writes those lines onto a draft invoice or bill. The caller can
  still edit them before submit.

## 10. Opening balances, year-end close and cash flow

- `importGlOpeningBalances` posts a cutover batch. The difference goes to the
  `openingBalanceEquity` mapping. Party-ledger accounts are refused here.
  `importPartyOpeningBalances` posts the customer and supplier items: a `documentRef` becomes a
  posted `openingItem` (`OI-{FY}-{seq:5}`) that shows up in ageing, and an item without one posts
  to the party with no open item. The same batch ref with the same content returns the original
  result; different content conflicts. A balanced old trial balance split across the two imports
  leaves opening equity at zero. Each batch posts one ledger transaction, so a GL batch takes at
  most 999 lines and a party batch at most 500 items; split larger cutovers into several batch
  refs. An item's `side` is stored on its `openingItem`, so supplier items (`cr`) settle through
  payments like bills.
- Soft-close every period, and leave the period that contains the year's last day soft-closed.
  `closeFiscalYear` then zeros income and expense, per dimension, into `retainedEarnings`. A
  large close posts in several balanced parts (`YE-{FY}-{run}`, then `YE-{FY}-{run}-2`, …), each
  within the ledger's 1000-entry limit.
  Profit and loss adds those closing entries back, so the year's result stays visible. An
  adjustment into the still-soft period can be closed again; only the residual posts.
  `reopenPeriod` refuses once the year is closed. A hard-closed ending period, or any period
  still open, refuses the close.
- `cashFlow` is the indirect statement. It starts from that profit, then the change in every
  non-cash balance sheet account, with closing transfers left out so retained earnings is not
  counted twice. `netCash` equals the change in accounts whose cash-flow category is `cash`.
  An account with no category is treated as operating.
- `contingentExposure({ asOf })` lists guarantees that are active, already issued, and not yet
  expired. It uses the current status, not a reconstruction of an earlier day.
