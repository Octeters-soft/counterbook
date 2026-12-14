# Counter Book · accounting

Double-entry accounting on top of `counterbook/ledger`: setup and fiscal calendar, periods and
their guards, a chart of accounts with subtypes, templates and mappings, dimensions, journal
vouchers, a posting rules engine, receivables and payables (trade documents, tax and withholding
providers, payments, open items, allocation, credit limit), statements, ageing and the core
reports. It also covers bank, petty cash, guarantees, retention, advances, opening balances,
year-end close and cash flow. Accounting is the only writer of the ledger's `gl` book. Guide:
[Accounting](../../docs/guides/accounting.md).

## Quick start

```ts
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';

const core = createCore({ database, plugins: [ledger(), party(), accounting(), myPlugin()] });

const api = core.api.accounting;
await api.setup(
  {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'Asia/Dubai',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  },
  ctx,
);
await api.createFiscalYear({ code: 'FY26', startDate: '2026-01-01', layout: 'monthly' }, ctx);
await api.applyCoaTemplate({ templateId: 'examplestan-standard' }, ctx);

const draft = await api.createJournal(
  {
    postingDate: '2026-01-10',
    currency: 'USD',
    lines: [
      { account: { code: '1010' }, debit: 500_000n },
      { account: { code: '3100' }, credit: 500_000n },
    ],
  },
  ctx,
);
await api.submitDocument({ documentType: 'accounting.journal', id: draft.id }, ctx);
```

- Amounts are integers in the functional currency's smallest unit; strings over HTTP.
- Ledger addresses are `acct:<accountId>[:party:<partyId>[:dr|cr:<documentId>]]`; debit is
  positive, credit negative.
- Documents get their number (`JV-FY26-00001`) at submit, from core's numbering series
  `accounting.journal`, `accounting.contra` and `accounting.adjustment`.
- Posted documents never change; correct them with `reverseDocument`.

## Receivables and payables

```ts
const api = core.api.accounting;
const customerId = '00000000-0000-4000-8000-000000000020';

const invoice = await api.createSalesInvoice(
  {
    partyId: customerId,
    documentDate: '2026-03-02',
    currency: 'USD',
    lines: [{ account: { code: '4100' }, amount: 100_000n, taxCategory: 'standard' }],
  },
  ctx,
);
await api.submitDocument({ documentType: 'accounting.salesInvoice', id: invoice.id }, ctx);

const receipt = await api.createPayment(
  {
    direction: 'in',
    partyId: customerId,
    method: 'transfer',
    account: { code: '1010' },
    amount: 60_000n,
    postingDate: '2026-03-20',
    currency: 'USD',
    allocations: [{ documentId: invoice.id, amount: 60_000n }],
  },
  ctx,
);
await api.submitDocument({ documentType: 'accounting.receipt', id: receipt.id }, ctx);

await api.ageing({ side: 'receivable', asOf: '2026-03-31', buckets: [0, 30, 60, 90] }, ctx);
```

- Every trade document is an **open item**: a ledger sub-address
  `acct:<control>:party:<party>:dr|cr:<documentId>` bounded at zero, so its outstanding amount is
  a ledger balance and over-allocation fails with `ACCOUNTING_OVER_ALLOCATION`.
- Taxes come from the provider named in the settings (`taxProviderId`,
  `withholdingProviderId`); without one, give `taxLines` yourself.
- Unallocated receipts stay on the party's bare address; `allocate` applies them, a credit note
  or an advance to a document later, and `unallocate` reverses that.
- With `creditLimitPolicy: 'warn' | 'block'`, posting a sales invoice beyond the customer's
  `creditLimit` emits `accounting.creditLimit.exceeded` or fails, unless the caller holds
  `accounting.creditLimit.override`.

## Services

Setup and calendar: `setup`, `getSettings`, `createFiscalYear`, `listFiscalYears`, `listPeriods`,
`closePeriod`, `reopenPeriod`.

Chart of accounts: `createAccount`, `updateAccount`, `deactivateAccount`, `getAccount`,
`listAccounts`, `listCoaTemplates`, `applyCoaTemplate`, `setDefaultAccount`,
`listDefaultAccounts`, `setPartyDefaultAccount`.

Dimensions: `defineDimension`, `upsertDimensionValue`, `listDimensions`, `listDimensionValues`,
`validateDimensions`, `setAccountDimensionRequirement`.

Documents: `createJournal`, `createSalesInvoice`, `createPurchaseBill`, `createCreditNote`,
`createDebitNote`, `createPayment`, `updateDraft`, `submitDocument`, `resumeSubmission`,
`cancelDocument`, `reverseDocument`, `postAdjustment`, `getDocument`, `listDocuments`.

`listDocuments` also takes `dimensions`. A document matches when any of its lines, laid over the
document's own dimensions, holds every entry. A payment carries its dimensions on the header
only.

Open items: `allocate`, `unallocate`, `listAllocations`. Tax: `listTaxProviders`.

Posting: `postFromSource` (runs a consumer's posting rule), `postJournal` (ad hoc lines).

Reports: `trialBalance`, `generalLedger`, `profitAndLoss`, `balanceSheet`, `partyStatement`,
`ageing`, `documentOutstanding`.

## Extension points

| Point                             | Use                                                                  |
| --------------------------------- | -------------------------------------------------------------------- |
| `accounting.dimensions`           | Code-defined dimension keys with `validate` (and optional `list`)    |
| `accounting.accountSubtypes`      | Extra subtypes: allowed types, party ledger, cash-flow category      |
| `accounting.coaTemplates`         | Chart-of-accounts templates with their mappings (country packs)      |
| `accounting.mappingKeys`          | Keys a posting rule resolves to an account (`events-agency.revenue`) |
| `accounting.postingRules`         | Rules for a source type or an event; `replaces` to override another  |
| `accounting.submissionChecks`     | Proceed or hold a submission (approval); hooks veto by throwing      |
| `accounting.taxProviders`         | Tax engines: taxes per document line (country packs)                 |
| `accounting.withholdingProviders` | Withholding per document or per payment (country packs)              |

## Options

```ts
import { accounting } from 'counterbook/accounting';

accounting({
  glWriters: 'accounting', // 'any' lets other plugins post to gl directly
  numberFormats: { journal: 'JV-{FY}-{seq:5}', salesInvoice: 'INV-{FY}-{seq:6}' },
});
```

Hosts that want per-project balances from the rollup set
`ledger({ books: { gl: { rollupDimensions: ['project'] } } })`.
