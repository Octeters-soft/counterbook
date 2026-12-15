# Counter Book · inventory

Locations, stock movements and their valuation. Quantity and value live in the ledger's `stock`
book. The GL stock accounts are its control accounts: every movement posts the same value to
both, in one transaction. It covers receipts, issues, returns, supplier returns, adjustments
and wastage, moving average and FIFO, stock accounts and GL journals, transfers, reservations,
counts, opening stock, revaluation, the backdating override and reports.

## Quick start

```ts
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';

const core = createCore({
  database,
  plugins: [ledger(), party(), accounting(), item(), inventory(), myPlugin()],
});
const api = core.api.inventory;

const main = await api.createLocation({ code: 'MAIN', name: 'Main store' }, ctx);
const receipt = await api.createMovement(
  {
    kind: 'receipt',
    locationId: main.id,
    postingDate: '2026-03-01',
    offsetAccount: { mapping: 'procurement.grni' },
    lines: [{ itemId: '00000000-0000-4000-8000-000000000011', quantity: '10', unitCost: '2.50' }],
  },
  ctx,
);
await api.postMovement({ movementId: receipt.id }, ctx);
await api.onHand({ locationId: main.id }, ctx);
```

## What a movement posts

| Kind             | Stock book                          | GL debit / credit                                        |
| ---------------- | ----------------------------------- | -------------------------------------------------------- |
| `receipt`        | location ← `stock:flow:receipt`     | stock / the caller's `offsetAccount`                     |
| `issue`          | location → `stock:flow:issue`       | the purpose's account (`consumption` by default) / stock |
| `return`         | location ← `stock:flow:issue`       | stock / the original issue's account                     |
| `supplierReturn` | location → `stock:flow:receipt`     | the caller's `offsetAccount` / stock                     |
| `adjustment`     | in or out, `stock:flow:adjustment`  | the reason's account, else `inventory.adjustment`        |
| `wastage`        | location → `stock:flow:wastage`     | the reason's account, else `inventory.wastage`           |
| `opening`        | location ← `stock:flow:opening`     | stock / `openingBalanceEquity` (one journal per batch)   |
| `revaluation`    | location ± `stock:flow:revaluation` | stock / the caller's `offsetAccount`                     |
| `transferOut`    | location → `stock:transit:<id>`     | `inventory.inTransit` / stock, if the accounts differ    |
| `transferIn`     | location ← `stock:transit:<id>`     | stock / `inventory.inTransit`, if the accounts differ    |

- **Moving average** per item and location. An outflow takes `round_half_even(value × q / Q)`,
  and all the value when it takes all the quantity.
- **FIFO** per item and location. Each inflow opens a layer (`stock:layer:<loc>:<item>:<id>` in
  the stock book); an outflow takes the oldest layers first. The method is the item's, then its
  category's, then the organization default, and it is locked while the item has stock.
- **Stock account:** item, then category chain, then location chain (`setStockAccount`), then the
  `inventory.stock` mapping. It must have subtype `stock`.
- **Dimensions** on GL lines and stock-book flow entries: location, then movement, then line.
- **Never negative:** `stock:loc:*:item:*` has a minimum of zero, so a concurrent second issue of
  the last unit fails with `INVENTORY_INSUFFICIENT_STOCK`.
- **Backdating:** a movement dated before the latest one for the same item and location fails
  with `STOCK_BACKDATED`, unless the caller has `inventory.backdate`. Then it posts on its date
  and one revaluation dated today corrects every later outflow (and its GL counter account).
- **Facts:** a posted movement cannot be edited (database triggers). `reverseMovement` posts the
  same values the other way.

## Documents

- **Transfers:** `createTransfer` → `dispatchTransfer` → `receiveTransfer` (partial receipts
  allowed) → `closeTransfer` to write off what never arrived. Value stays in
  `stock:transit:<id>` meanwhile.
- **Reservations:** `reserve` places a ledger hold, so other issues cannot take that stock. An
  issue line with `reservationId` consumes it; `releaseReservation` frees the rest.
- **Counts:** `startCount` → `recordCount` → `submitCount` (submission checks may hold it,
  `resumeCount` decides). Enter pending receipts and issues first, and submit right after
  counting: `submitCount` fixes each line's difference (counted − on hand), and posting applies
  it to whatever is on hand then. A movement made before the count but entered after submission
  is therefore applied twice; reject such a count.
  - While held, `getCount` shows the differences, and another count of the same item at that
    location is refused (`INVENTORY_COUNT_PENDING`).
  - Approval posts on the count's date, or on the date of a later movement of an item that
    differs.
  - Rejection clears the counted quantities: count again, then submit.
- **Opening stock:** `importOpeningStock({ batchRef, date, lines })`, idempotent per batch.
- **Revaluation:** `revalue({ locationId, postingDate, offsetAccount, lines: [{ itemId, value }] })`
  sets a new total value.

## Reports

`onHand` (with reserved and available), `movementHistory`, `valuation` (with the GL comparison
per stock account), `ageing`, `consumption` (by month and dimension) and `stockReconciliation`.

## Extension points

- `inventory.issuePurposes`: where an issue's cost goes. `{ id, account?, requiredDimensions?,
counterLines?(ctx, issue) }`. Built in: `consumption`.
- `inventory.submissionChecks`: accounting's `SubmissionCheck` for movements (document types
  `inventory.<kind>`, and `inventory.count`). A hold leaves the document `submitted` until
  `resumeMovement` or `resumeCount`.

## Permissions

`inventory.read`, `inventory.write`, `inventory.count`, `inventory.configure`,
`inventory.backdate`, `inventory.resume`.
