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

## Working with documents from a host app

- **Row version.** Requisitions, RFQs, quotations, orders and receipts carry `rowVersion`. It
  starts at 1 and rises by one on every change. An update passes the version it read and gets
  `PROCUREMENT_VERSION_CONFLICT` (409) when the document moved on.
- **Draft edits.** `updateRequisition`, `updateRfq`, `updateQuotation`, `updateOrder` and
  `updateReceipt` replace a draft's fields and lines. They take the same permission and the
  same checks as the create. Any other status is refused with `PROCUREMENT_INVALID_TRANSITION`.
  A quotation keeps its RFQ and supplier, and a receipt keeps its order.
- **Lists.** Every document type has a list service (`listRequisitions`, `listRfqs`,
  `listQuotations`, `listComparisons`, `listOrders`, `listReceipts`, `listSupplierReturns`). They
  filter by status and by `dimensions` (a document matches when any line holds every entry) and
  return `{ items, next }`, newest first. Pass `next` back as `before` for the next page.
- **RFQ states.** `cancelRfq` takes a reason and works on a draft or sent RFQ with no comparison
  waiting for approval or already approved. Awarding a comparison closes the RFQ. A closed or
  cancelled RFQ takes no new comparison. An expired quotation keeps the status `submitted` in
  storage and reads as `expired` once its valid-until date has passed.
- **Fulfilment.** `requisitionStatus` gives, per requisition line, the quantity requested, the
  quantity on RFQs that are not cancelled, and the quantity on submitted, open or closed
  orders. A draft order that has a number counts too: it was rejected or is being amended.
- **Amendments.** `amendOrder` changes an open order that has no receipt, and no bill made
  before receipt that is not cancelled or reversed. It releases the budget, replaces the lines, raises the
  revision and returns the order to `draft`. Call `submitOrder` to run the checks, the approval
  and the budget holds again. The order keeps its number and its supplier. While it waits, it
  takes no receipt and holds no budget, and a rejection does not bring back the old lines.
- **Short close.** `closeOrder` releases the budget for what did not arrive. Goods received and
  not yet billed stay committed until their bill posts, a return takes them back, or their
  receipt is reversed. A bill takes no more than the order still holds; the rest is actual,
  under the budget's `actual` policy.
- **Reversed bills.** Reversing a purchase bill gives its budget back, and the order holds that
  part again. A closed order holds only what is received and unbilled. The price variance
  journals and the stock revaluation that the bill posted stay: correct them by hand.
- **Approval rules.** A requisition, comparison or order sends its approval subject with the
  dimensions that all of its lines share. When lines differ on a dimension, that dimension is
  left out, so a rule on one project does not catch a document that spans two. A host app that
  needs one project per document must enforce it before it submits. Orders send the supplier as
  the subject's party, and so does a comparison that awards one supplier.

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
