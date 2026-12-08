// SPDX-License-Identifier: MIT

/* A realistic organization built through the public HTTP API: accounting set up, parties, items,
 * stock, ledger posts, documents, budget and procurement. Shared by the idempotency sweep (each
 * call replayed) and the tenant isolation sweep (organization A). */

export type Body = Record<string, unknown> & { id?: string };
type Line = Record<string, unknown> & { id: string };

/** A mutation that must succeed, returning its body. */
export type Call = (path: string, body: unknown) => Promise<Body>;
/** A query, returning its body as is. */
export type Read = (path: string, body: unknown) => Promise<{ body: Body }>;

function first(lines: unknown): Line {
  const row = (lines as Line[])[0];
  if (!row) throw new Error('missing line');
  return row;
}

export interface BuiltWorld {
  readonly accounts: Readonly<Record<string, string>>;
  readonly supplier: Body;
  readonly customer: Body;
  readonly cement: Body;
  readonly store: Body;
  readonly site: Body;
}

export async function buildWorld(twice: Call, post: Read): Promise<BuiltWorld> {
  // Accounting setup, the calendar, the chart and GL opening balances.
  await twice('/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
    taxProviderId: 'examplestan-sales-tax',
  });
  await twice('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await twice('/accounting/accounts/template', {
    templateId: 'examplestan-standard',
  });
  const ids: Record<string, string> = {};
  for (const account of chart.accounts as { code: string; id: string }[]) {
    ids[account.code] = account.id;
  }
  await twice('/accounting/opening/gl', {
    batchRef: 'cutover',
    goLiveDate: '2026-01-01',
    lines: [
      { account: { code: '1010' }, amount: '500000' },
      { account: { code: '3100' }, amount: '-500000' },
    ],
  });

  // Party and item.
  const supplier = await twice('/party/parties', {
    kind: 'organization',
    displayName: 'Harbour Building Supplies',
    roles: [{ role: 'supplier' }],
    taxIdentifiers: [{ type: 'examplestan-tin', value: '123456784' }],
  });
  const customer = await twice('/party/parties', {
    kind: 'person',
    displayName: 'R. Das',
    legalName: 'Rina Das',
    roles: [{ role: 'customer' }],
  });
  const bag = await twice('/item/units', { code: 'bag', name: 'Bag' });
  const cement = await twice('/item/items', {
    type: 'stock',
    name: 'Cement',
    stockUnitId: bag.id,
  });
  const store = await twice('/inventory/locations', { code: 'W', name: 'Warehouse' });
  const site = await twice('/inventory/locations', { code: 'S', name: 'Site' });

  // Ledger: the country pack's statistical book takes direct posts.
  await twice('/ledger/transactions', {
    book: 'examplestan-statistics',
    reference: 'census-2026',
    effectiveDate: '2026-06-01',
    metadata: { census: '2026' },
    entries: [
      { account: 'headcount:region:north', asset: 'EMPLOYEE/0', amount: '12' },
      { account: 'headcount:total', asset: 'EMPLOYEE/0', amount: '-12' },
    ],
  });

  // Accounting documents: a journal, a sales invoice and its receipt, a cheque payment.
  const journal = await twice('/accounting/journals', {
    postingDate: '2026-01-20',
    currency: 'USD',
    lines: [
      { account: { code: '5300' }, debit: '2500' },
      { account: { code: '1010' }, credit: '2500' },
    ],
  });
  await twice('/accounting/documents/submit', {
    documentType: 'accounting.journal',
    id: journal.id,
  });
  const invoice = await twice('/accounting/sales-invoices', {
    partyId: customer.id,
    documentDate: '2026-03-02',
    currency: 'USD',
    lines: [{ account: { code: '4100' }, amount: '10000', taxCategory: 'standard' }],
  });
  await twice('/accounting/documents/submit', {
    documentType: 'accounting.salesInvoice',
    id: invoice.id,
  });
  const receipt = await twice('/accounting/payments', {
    direction: 'in',
    partyId: customer.id,
    method: 'transfer',
    account: { code: '1010' },
    amount: '5000',
    postingDate: '2026-03-10',
    currency: 'USD',
    allocations: [{ documentId: invoice.id, amount: '5000' }],
  });
  await twice('/accounting/documents/submit', {
    documentType: 'accounting.receipt',
    id: receipt.id,
  });
  const bankParty = await twice('/party/parties', {
    kind: 'organization',
    displayName: 'Examplestan National Bank',
    roles: [{ role: 'bank' }],
  });
  await twice('/accounting/bank-accounts', {
    account: { code: '1010' },
    bankPartyId: bankParty.id,
    accountName: 'Operating',
  });

  // Inventory: a receipt movement, a transfer, a reservation, a count, opening stock.
  const movement = await twice('/inventory/movements', {
    kind: 'receipt',
    locationId: store.id,
    postingDate: '2026-03-01',
    offsetAccount: { code: '2160' },
    lines: [{ itemId: cement.id, quantity: '50', unitCost: '5' }],
  });
  await twice('/inventory/movements/post', { movementId: movement.id });
  const transfer = await twice('/inventory/transfers', {
    fromLocationId: store.id,
    toLocationId: site.id,
    postingDate: '2026-03-02',
    lines: [{ itemId: cement.id, quantity: '10' }],
  });
  await twice('/inventory/transfers/dispatch', { transferId: transfer.id });
  await twice('/inventory/reservations', {
    locationId: store.id,
    itemId: cement.id,
    quantity: '5',
    source: { type: 'e2e10', id: 'job-1' },
  });
  await twice('/inventory/reasons', { code: 'count', name: 'Stock count', direction: 'both' });
  const count = await twice('/inventory/counts', {
    locationId: store.id,
    postingDate: '2026-03-03',
    reasonCode: 'count',
  });
  await twice('/inventory/counts/record', {
    stockCountId: count.id,
    lines: [{ itemId: cement.id, countedQuantity: '38' }],
  });
  await twice('/inventory/counts/submit', { stockCountId: count.id });
  await twice('/inventory/opening', {
    batchRef: 'OB-SITE',
    date: '2026-01-01',
    lines: [{ locationId: site.id, itemId: cement.id, quantity: '4', unitCost: '5' }],
  });

  // Budget: create, submit, revise.
  const plan = await twice('/budget/budgets', {
    code: 'MAT',
    name: 'Materials',
    from: '2026-01-01',
    to: '2026-12-31',
    policy: { requisition: 'warn', order: 'warn', actual: 'warn' },
    lines: [{ accountId: ids['5400'], amount: '100000' }],
  });
  const approved = await twice('/budget/budgets/submit', { id: plan.id });
  await twice('/budget/budgets/revise', {
    id: plan.id,
    rowVersion: approved.rowVersion,
    lines: [{ accountId: ids['5400'], amount: '150000' }],
  });

  // Procurement: requisition, order, receipt, bill, return, direct purchase.
  const req = await twice('/procurement/requisitions', {
    documentDate: '2026-03-04',
    lines: [
      {
        itemId: cement.id,
        quantity: '20',
        estimatedPrice: '500',
        locationId: store.id,
        taxCategory: 'standard',
      },
    ],
  });
  await twice('/procurement/requisitions/submit', { id: req.id });
  const order = await twice('/procurement/orders', {
    partyId: supplier.id,
    documentDate: '2026-03-04',
    lines: [
      {
        itemId: cement.id,
        quantity: '20',
        unitPrice: '500',
        locationId: store.id,
        taxCategory: 'standard',
      },
    ],
  });
  const opened = await twice('/procurement/orders/submit', { id: order.id });
  const goods = await twice('/procurement/receipts', {
    orderId: order.id,
    locationId: store.id,
    postingDate: '2026-03-05',
    lines: [{ orderLineId: first(opened.lines).id, quantityAccepted: '20' }],
  });
  const received = await twice('/procurement/receipts/post', { id: goods.id });
  const bill = await twice('/procurement/bills', {
    partyId: supplier.id,
    documentDate: '2026-03-06',
    lines: [{ receiptLineId: first(received.lines).id, quantity: '20', unitPrice: '500' }],
  });
  await twice('/accounting/documents/submit', {
    documentType: 'accounting.purchaseBill',
    id: bill.billId,
  });
  const back = await twice('/procurement/returns', {
    receiptId: goods.id,
    postingDate: '2026-03-07',
    lines: [{ receiptLineId: first(received.lines).id, quantity: '2' }],
  });
  await twice('/procurement/returns/post', { id: back.id });
  await twice('/procurement/direct', {
    partyId: supplier.id,
    locationId: store.id,
    postingDate: '2026-03-08',
    lines: [{ itemId: cement.id, quantity: '3', unitPrice: '500', taxCategory: 'standard' }],
    payment: { method: 'transfer', account: { code: '1010' } },
  });

  // A cheque to the supplier, and its clearing.
  const cheque = await twice('/accounting/payments', {
    direction: 'out',
    partyId: supplier.id,
    method: 'cheque',
    account: { code: '1010' },
    amount: '1000',
    postingDate: '2026-03-15',
    currency: 'USD',
    chequeNumber: 'CHQ-1010',
    purpose: 'advance',
  });
  const paid = await twice('/accounting/documents/submit', {
    documentType: 'accounting.payment',
    id: cheque.id,
  });
  await twice('/accounting/cheques/transition', {
    chequeId: paid.chequeId,
    to: 'cleared',
    date: '2026-03-18',
  });

  // Periods close in order: close January.
  const periods = (await post('/accounting/periods/list', {})).body as unknown as Line[];
  await twice('/accounting/periods/close', { periodId: periods[0]?.id, to: 'softClosed' });

  return { accounts: ids, supplier, customer, cement, store, site };
}
