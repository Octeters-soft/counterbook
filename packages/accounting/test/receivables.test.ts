// SPDX-License-Identifier: MIT
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonical, golden, goldenDir } from './golden/harness.js';
import { reports, script } from './golden/trading-month/script.js';
import type { Scenario } from './golden/trading-month/script.js';
import { customer, rollup, setup, tradeOrg } from './helpers.js';
import type { T } from './helpers.js';

const expectedDir = goldenDir('trading-month');

let t: T;
let s: Scenario;
let before: Record<string, unknown>;
beforeAll(async () => {
  t = await setup({ poolSize: 10 });
  s = await script(t);
  before = await reports(t, s);
});
afterAll(async () => {
  await t.close();
});

interface Amounts {
  buckets: bigint[];
  unapplied: bigint;
  retention: bigint;
  advance: bigint;
  total: bigint;
}
interface Ageing {
  totals: Amounts;
  parties: (Amounts & { partyId: string })[];
  items: { documentId: string | null; column: string; bucket: number | null; amount: bigint }[];
}
interface Statement {
  opening: bigint;
  closing: bigint;
  debit: bigint;
  credit: bigint;
  lines: { number: string | null; kind: string | null; debit: bigint; credit: bigint }[];
}

describe('golden fixture: trading month (receivables and payables)', () => {
  it('matches the expected reports', () => {
    for (const [name, report] of Object.entries(before)) {
      golden(expectedDir, name, canonical(report, s.acct));
    }
  });

  it('matches the hand-computed ageing', () => {
    const ar = before['ageing-receivable'] as Ageing;
    expect(ar.totals).toEqual({
      buckets: [70_000n, 50_500n, 0n, 0n],
      unapplied: -20_000n,
      retention: 10_000n,
      advance: -50_000n,
      total: 60_500n,
    });
    expect(ar.parties.map((p) => [p.partyId, p.total])).toEqual([
      [s.parties.c1, 30_000n],
      [s.parties.c2, 30_500n],
    ]);
    const byDocument = before['ageing-receivable-by-document-date'] as Ageing;
    expect(byDocument.totals.buckets).toEqual([0n, 120_500n, 0n, 0n]);
    const ap = before['ageing-payable'] as Ageing;
    expect(ap.totals).toEqual({
      buckets: [20_000n, 0n, 0n, 0n],
      unapplied: 0n,
      retention: 0n,
      advance: 0n,
      total: 20_000n,
    });
  });

  it('ties the ageing to the control balances and the statements to the ageing', async () => {
    const tb = (await t.core.api.accounting.trialBalance({ asOf: '2026-01-31' }, s.ctx)) as {
      rows: { code: string; balance: bigint }[];
    };
    const bal = (code: string) => tb.rows.find((r) => r.code === code)?.balance ?? 0n;
    const ar = before['ageing-receivable'] as Ageing;
    expect(ar.totals.total).toBe(bal('1200') + bal('1300') - bal('2400'));
    const ap = before['ageing-payable'] as Ageing;
    expect(ap.totals.total).toBe(bal('2100'));
    const c1 = before['statement-c1'] as Statement;
    expect([c1.opening, c1.closing]).toEqual([0n, 30_000n]);
    expect(c1.debit - c1.credit).toBe(c1.closing);
    const c2 = before['statement-c2-without-allocations'] as Statement;
    expect(c2.closing).toBe(30_500n);
    expect(c2.lines.map((l) => l.kind)).toEqual(['salesInvoice', 'salesCreditNote', 'receipt']);
    const s1 = before['statement-s1'] as Statement;
    expect(s1.closing).toBe(-20_000n);
  });

  it('pages statements with a (date, seq) keyset cursor', async () => {
    const api = t.core.api.accounting;
    const full = await api.partyStatement(
      { partyId: s.parties.c2, from: '2026-01-01', to: '2026-01-31' },
      s.ctx,
    );
    const seen = [];
    let after: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await api.partyStatement(
        {
          partyId: s.parties.c2,
          from: '2026-01-01',
          to: '2026-01-31',
          limit: 2,
          ...(after ? { after } : {}),
        },
        s.ctx,
      );
      expect(page.totalLines).toBe(full.totalLines);
      seen.push(...page.lines);
      if (!page.next) break;
      after = page.next;
    }
    expect(seen).toEqual(full.lines);
    expect(full.lines.map((l) => l.balance).at(-1)).toBe(full.closing);
    const late = await api.partyStatement(
      { partyId: s.parties.c2, from: '2026-01-19', to: '2026-01-31' },
      s.ctx,
    );
    expect(late.opening).toBe(92_000n - 11_500n);
  });

  it('returns identical reports after the ledger rollup', async () => {
    await rollup(t, s.ctx);
    const after = await reports(t, s);
    expect(canonical(after, s.acct)).toEqual(canonical(before, s.acct));
  });
});

const opArb = fc.oneof(
  fc.record({ op: fc.constant('invoice' as const), amount: fc.bigInt({ min: 1n, max: 5_000n }) }),
  fc.record({ op: fc.constant('receipt' as const), amount: fc.bigInt({ min: 1n, max: 5_000n }) }),
  fc.record({
    op: fc.constant('allocate' as const),
    pick: fc.nat(),
    amount: fc.bigInt({ min: 1n, max: 6_000n }),
  }),
  fc.record({ op: fc.constant('unallocate' as const), pick: fc.nat() }),
);

describe('open-item invariants (property-based)', () => {
  it('never over-allocates and keeps items, ageing and control balance in step', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10 }), async (ops) => {
        const org = await tradeOrg(t);
        const api = t.core.api.accounting;
        const c = await customer(t, org.ctx);
        const invoices: { id: string; open: bigint }[] = [];
        const allocations: { id: string; invoice: number; amount: bigint; live: boolean }[] = [];
        let unapplied = 0n;
        let control = 0n;
        for (const op of ops) {
          if (op.op === 'invoice') {
            const d = await api.createSalesInvoice(
              {
                partyId: c.id,
                documentDate: '2026-01-10',
                currency: 'USD',
                lines: [{ account: { code: '4100' }, amount: op.amount }],
              },
              org.ctx,
            );
            await api.submitDocument(
              { documentType: 'accounting.salesInvoice', id: d.id },
              org.ctx,
            );
            invoices.push({ id: d.id, open: op.amount });
            control += op.amount;
          } else if (op.op === 'receipt') {
            const r = await api.createPayment(
              {
                direction: 'in',
                partyId: c.id,
                method: 'transfer',
                account: { code: '1100' },
                amount: op.amount,
                postingDate: '2026-01-11',
                currency: 'USD',
              },
              org.ctx,
            );
            await api.submitDocument({ documentType: 'accounting.receipt', id: r.id }, org.ctx);
            unapplied += op.amount;
            control -= op.amount;
          } else if (op.op === 'allocate') {
            const index = invoices.length ? op.pick % invoices.length : -1;
            const inv = invoices[index];
            if (!inv) continue;
            const call = api.allocate(
              {
                from: { partyAccount: { partyId: c.id, account: { code: '1200' } } },
                to: { documentId: inv.id },
                amount: op.amount,
                date: '2026-01-12',
              },
              org.ctx,
            );
            if (op.amount <= inv.open && op.amount <= unapplied) {
              const a = await call;
              inv.open -= op.amount;
              unapplied -= op.amount;
              allocations.push({ id: a.id, invoice: index, amount: op.amount, live: true });
            } else {
              await expect(call).rejects.toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });
            }
          } else {
            const live = allocations.filter((a) => a.live);
            const a = live.length ? live[op.pick % live.length] : undefined;
            if (!a) continue;
            await api.unallocate({ allocationId: a.id, date: '2026-01-13' }, org.ctx);
            a.live = false;
            const inv = invoices[a.invoice];
            if (inv) inv.open += a.amount;
            unapplied += a.amount;
          }
        }
        for (const inv of invoices) {
          const o = await api.documentOutstanding({ documentId: inv.id }, org.ctx);
          expect(o.outstanding).toBe(inv.open);
          expect(o.outstanding >= 0n).toBe(true);
        }
        const ageing = await api.ageing(
          { side: 'receivable', asOf: '2026-12-31', buckets: [0] },
          org.ctx,
        );
        expect(ageing.totals.unapplied).toBe(-unapplied);
        expect(ageing.totals.total).toBe(control);
        expect(ageing.totals.buckets.reduce((x, y) => x + y, 0n)).toBe(
          invoices.reduce((x, i) => x + i.open, 0n),
        );
        const statement = await api.partyStatement(
          { partyId: c.id, from: '2026-01-01', to: '2026-12-31', showAllocations: false },
          org.ctx,
        );
        expect(statement.closing).toBe(control);
        expect(statement.lines.every((l) => l.kind !== 'allocation')).toBe(true);
      }),
      { numRuns: 15 },
    );
  });
});
