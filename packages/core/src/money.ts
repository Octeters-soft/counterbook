// SPDX-License-Identifier: MIT
import { Decimal as DecimalJs } from 'decimal.js';
import { z } from 'zod';

export const Decimal = DecimalJs.clone({ precision: 40, rounding: DecimalJs.ROUND_HALF_EVEN });
export type Decimal = DecimalJs;

const CURRENCY = /^[A-Z]{3}$/;

export class MoneyError extends Error {
  override name = 'MoneyError';
}

export class Money {
  readonly amount: bigint;
  readonly currency: string;
  readonly precision: number;

  constructor(amount: bigint, currency: string, precision: number) {
    if (!CURRENCY.test(currency)) throw new MoneyError(`Invalid currency code: ${currency}`);
    if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
      throw new MoneyError(`Invalid precision: ${precision}`);
    }
    this.amount = amount;
    this.currency = currency;
    this.precision = precision;
    Object.freeze(this);
  }

  static zero(currency: string, precision: number): Money {
    return new Money(0n, currency, precision);
  }

  static fromDecimal(value: string | Decimal, currency: string, precision: number): Money {
    const d = new Decimal(value);
    const scaled = d.mul(new Decimal(10).pow(precision));
    if (!scaled.isInteger()) {
      throw new MoneyError(`${d.toString()} has more than ${precision} decimal places`);
    }
    return new Money(BigInt(scaled.toFixed(0)), currency, precision);
  }

  private check(other: Money): void {
    if (other.currency !== this.currency || other.precision !== this.precision) {
      throw new MoneyError(
        `Currency mismatch: ${this.currency}/${this.precision} vs ${other.currency}/${other.precision}`,
      );
    }
  }

  add(other: Money): Money {
    this.check(other);
    return new Money(this.amount + other.amount, this.currency, this.precision);
  }

  subtract(other: Money): Money {
    this.check(other);
    return new Money(this.amount - other.amount, this.currency, this.precision);
  }

  negate(): Money {
    return new Money(-this.amount, this.currency, this.precision);
  }

  isZero(): boolean {
    return this.amount === 0n;
  }

  isNegative(): boolean {
    return this.amount < 0n;
  }

  compare(other: Money): -1 | 0 | 1 {
    this.check(other);
    return this.amount < other.amount ? -1 : this.amount > other.amount ? 1 : 0;
  }

  equals(other: Money): boolean {
    return (
      this.currency === other.currency &&
      this.precision === other.precision &&
      this.amount === other.amount
    );
  }

  allocate(ratios: readonly (number | bigint | string | Decimal)[]): Money[] {
    return allocate(this.amount, ratios).map((a) => new Money(a, this.currency, this.precision));
  }

  toDecimalString(): string {
    return new Decimal(this.amount.toString())
      .div(new Decimal(10).pow(this.precision))
      .toFixed(this.precision);
  }

  toJSON(): { amount: string; currency: string; precision: number } {
    return { amount: this.amount.toString(), currency: this.currency, precision: this.precision };
  }
}

export function allocate(
  amount: bigint,
  ratios: readonly (number | bigint | string | Decimal)[],
): bigint[] {
  if (ratios.length === 0) throw new MoneyError('allocate needs at least one ratio');
  const rs = ratios.map((r) => new Decimal(typeof r === 'bigint' ? r.toString() : r));
  if (rs.some((r) => r.isNegative() || !r.isFinite())) {
    throw new MoneyError('Ratios must be finite and non-negative');
  }
  const total = rs.reduce((a, b) => a.add(b), new Decimal(0));
  if (total.isZero()) throw new MoneyError('Ratios must not all be zero');

  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const absD = new Decimal(abs.toString());
  const parts = rs.map((r) => {
    const exact = absD.mul(r).div(total);
    const floor = exact.floor();
    return { floor: BigInt(floor.toFixed(0)), remainder: exact.sub(floor) };
  });
  let left = abs - parts.reduce((s, p) => s + p.floor, 0n);
  const order = parts
    .map((p, i) => ({ i, r: p.remainder }))
    .sort((a, b) => b.r.comparedTo(a.r) || a.i - b.i);
  const result = parts.map((p) => p.floor);
  for (const { i } of order) {
    if (left === 0n) break;
    result[i] = (result[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return negative ? result.map((r) => -r) : result;
}

const INTEGER = /^-?\d+$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;

/** The largest amount a `bigint` column holds: 2^63 − 1 minor units. */
export const MAX_AMOUNT = 9223372036854775807n;

/**
 * An integer amount in minor units, as a `bigint` or an integer string, within ±`MAX_AMOUNT` so it
 * fits the `bigint` columns it is stored in. Anything larger fails validation on its own field.
 */
export function bigintAmount() {
  return z
    .union([
      z.bigint(),
      z
        .string()
        .max(40, 'Expected an integer string')
        .regex(INTEGER, 'Expected an integer string')
        .transform((s) => BigInt(s)),
    ])
    .pipe(
      z.bigint().min(-MAX_AMOUNT, 'Amount is too small').max(MAX_AMOUNT, 'Amount is too large'),
    );
}

/**
 * A decimal string that fits a `numeric(precision, scale)` column: at most `precision − scale`
 * integer digits and `scale` fraction digits. Negative values only with `negative: true`.
 */
export function boundedDecimal(options: {
  readonly precision: number;
  readonly scale: number;
  readonly negative?: boolean;
}) {
  const { precision, scale } = options;
  const whole = precision - scale;
  if (!Number.isInteger(whole) || whole < 1 || scale < 0) {
    throw new Error(`boundedDecimal: invalid precision ${precision} and scale ${scale}`);
  }
  const sign = options.negative ? '-?' : '';
  const fraction = scale > 0 ? `(\\.\\d{1,${scale}})?` : '';
  const pattern = new RegExp(`^${sign}\\d{1,${whole}}${fraction}$`);
  return z
    .string()
    .regex(
      pattern,
      `Expected a decimal with at most ${whole} integer and ${scale} fraction digits`,
    );
}

export function decimal() {
  return z.union([
    z.instanceof(Decimal),
    z
      .string()
      .regex(DECIMAL, 'Expected a decimal string')
      .transform((s) => new Decimal(s)),
  ]);
}

export function currencyCode() {
  return z.string().regex(CURRENCY, 'Expected an ISO 4217 currency code');
}
