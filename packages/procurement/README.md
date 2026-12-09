# Counter Book · procurement

Buying, from requisition to bill: requisitions, requests for quotation, supplier quotations,
comparisons, purchase orders, goods receipts, the bill match, supplier returns and direct
purchases. Orders hold budget, receipts write stock and accrue goods received not invoiced,
and the bill clears the accrual and consumes the budget.

## Quick start

```ts
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { budget } from 'counterbook/budget';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { procurement } from 'counterbook/procurement';

const supplierId = '00000000-0000-4000-8000-000000000030';
const cementId = '00000000-0000-4000-8000-000000000031';
const storeId = '00000000-0000-4000-8000-000000000032';

const core = createCore({
  database,
  plugins: [
    ledger(),
    party(),
    item(),
    accounting(),
    budget(),
    inventory(),
    procurement(),
    myPlugin(),
  ],
});
const api = core.api.procurement;

await api.configure({ receiptTolerancePct: 5, priceTolerancePct: 10 }, ctx);
const draft = await api.createOrder(
  {
    partyId: supplierId,
    documentDate: '2026-03-01',
    lines: [{ itemId: cementId, quantity: '100', unitPrice: 500n, locationId: storeId }],
  },
  ctx,
);
const order = await api.submitOrder({ id: draft.id }, ctx); // open; budget held
const orderLine = order.lines[0];
if (!orderLine) throw new Error('the order has a line');
const receipt = await api.postReceipt(
  {
    id: (
      await api.createReceipt(
        {
          orderId: order.id,
          locationId: storeId,
          postingDate: '2026-03-05',
          lines: [{ orderLineId: orderLine.id, quantityAccepted: '60' }],
        },
        ctx,
      )
    ).id,
  },
  ctx,
); // Dr stock, Cr goods received not invoiced
const receiptLine = receipt.lines[0];
if (!receiptLine) throw new Error('the receipt has a line');
const bill = await api.createBill(
  {
    partyId: supplierId,
    documentDate: '2026-03-10',
    lines: [{ receiptLineId: receiptLine.id, quantity: '60', unitPrice: 550n }],
  },
  ctx,
);
await core.api.accounting.submitDocument(
  { documentType: 'accounting.purchaseBill', id: bill.billId },
  ctx,
);
```

When the bill posts, procurement clears the price difference (to stock for what is still on
hand, to `procurement.priceVariance` for what was issued), consumes the budget commitment at
the order price plus the difference as actual, and records the supplier's price in item's
price history.

## Settings

| Setting                | Meaning                                                                 |
| ---------------------- | ----------------------------------------------------------------------- |
| `receiptTolerancePct`  | How far receipts and billed quantities may exceed the order, in percent |
| `priceTolerancePct`    | Billed price band around the order price, in percent                    |
| `priceToleranceAmount` | The same band in minor units; the wider of the two applies              |
| `issuedVariance`       | `priceVariance` (default) or `consumption` for the issued share         |
| `billBeforeReceipt`    | `never` (default) or `nonStock`: bill a non-stock order line unreceived |

A billed quantity over the receipt tolerance vetoes the bill (`PROCUREMENT_OVERBILLED`). A
price outside the band holds it with reason `price_variance` until someone resumes it.

## Mapping keys

`procurement.goodsReceivedNotInvoiced` (subtype `goodsReceivedNotInvoiced`) and
`procurement.priceVariance` (subtype `priceVariance`). Stock lines are budgeted on
`inventory.consumption`.

## Extension points

- `procurement.submissionChecks`: approval of requisitions, comparisons and orders.
- `procurement.lineChecks`: veto requisition and order lines (for example, a country pack
  that requires a tax category on supplier lines).
