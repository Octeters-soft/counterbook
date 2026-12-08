// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { allocate, bigintAmount, Decimal, Money } from '../src/money.js';
import { canonicalJson, tag, untag } from '../src/json.js';

describe('allocate', () => {
  it('splits by largest remainder and sums exactly', () => {
    expect(allocate(100n, [1, 1, 1])).toEqual([34n, 33n, 33n]);
    expect(allocate(5n, [3, 7])).toEqual([2n, 3n]);
    expect(allocate(-100n, [1, 1, 1])).toEqual([-34n, -33n, -33n]);
    expect(allocate(1n, [0, 1])).toEqual([0n, 1n]);
  });

  it('always sums to the amount', () => {
    for (let amount = -50n; amount <= 50n; amount += 7n) {
      const parts = allocate(amount, ['0.1', '0.2', '0.3', '0.4']);
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(amount);
    }
  });

  it('rejects bad ratios', () => {
    expect(() => allocate(1n, [])).toThrow();
    expect(() => allocate(1n, [0, 0])).toThrow();
    expect(() => allocate(1n, [-1, 2])).toThrow();
  });
});

describe('Money', () => {
  it('adds, compares and formats', () => {
    const a = Money.fromDecimal('12.34', 'USD', 2);
    const b = new Money(66n, 'USD', 2);
    expect(a.add(b).amount).toBe(1300n);
    expect(a.add(b).toDecimalString()).toBe('13.00');
    expect(a.compare(b)).toBe(1);
    expect(() => a.add(new Money(1n, 'EUR', 2))).toThrow(/Currency mismatch/);
    expect(() => Money.fromDecimal('1.234', 'USD', 2)).toThrow();
  });
});

describe('codecs and JSON', () => {
  it('parses amounts from bigint or string', () => {
    expect(bigintAmount().parse('42')).toBe(42n);
    expect(bigintAmount().parse(42n)).toBe(42n);
    expect(bigintAmount().safeParse('4.2').success).toBe(false);
  });

  it('canonical JSON sorts keys and stringifies bigint', () => {
    expect(canonicalJson({ b: 1n, a: { d: 1, c: [2n] } })).toBe('{"a":{"c":["2"],"d":1},"b":"1"}');
  });

  it('tag/untag round-trips special values', () => {
    const value = { n: 5n, d: new Decimal('1.50'), t: new Date('2026-01-01T00:00:00Z'), s: ['x'] };
    const back = untag(JSON.parse(JSON.stringify(tag(value)))) as typeof value;
    expect(back.n).toBe(5n);
    expect(back.d.toString()).toBe('1.5');
    expect(back.t.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(back.s).toEqual(['x']);
  });
});
