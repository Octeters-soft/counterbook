// SPDX-License-Identifier: MIT
/*
 * What crosses HTTP: the wire form of service inputs and outputs, the
 * client contract of a plugin, and input schemas whose wire form is exact.
 */
import type { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { AnySchema, EndpointDefinition } from './plugin.js';

/**
 * A service output as the HTTP adapter sends it (`toWireJson`): `bigint`, decimals and dates
 * become strings, deeply.
 */
export type WireOutput<T> = T extends bigint
  ? string
  : T extends Decimal
    ? string
    : T extends Date
      ? string
      : T extends readonly (infer U)[]
        ? WireOutput<U>[]
        : T extends object
          ? { [K in keyof T]: WireOutput<T[K]> }
          : T;

/**
 * A service input as a client may pass it: decimals as strings. `bigint` and `Date` stay
 * allowed, because the client serializes them.
 */
export type WireInput<T> = T extends Decimal
  ? string
  : T extends bigint | Date
    ? T
    : T extends readonly (infer U)[]
      ? readonly WireInput<U>[]
      : T extends object
        ? { [K in keyof T]: WireInput<T[K]> }
        : T;

/** The client contract of one service: its wire input and output. */
export interface WireContract<I = unknown, O = unknown> {
  readonly input: I;
  readonly output: O;
}

/**
 * The client contract of a plugin: one entry per service that one of `E` reaches, typed from
 * the service's schemas. `@counterbook/client` turns each entry into a method.
 */
export type ClientApiOf<S, E extends readonly EndpointDefinition[]> = {
  [K in E[number]['service'] & keyof S]: S[K] extends {
    readonly input: infer I extends AnySchema;
    readonly output: infer O extends AnySchema;
  }
    ? WireContract<WireInput<z.input<I>>, WireOutput<z.output<O>>>
    : never;
};

const INTEGER = /^-?\d+$/;

/**
 * An integer amount input: a `bigint`, a safe integer number or an integer string. It accepts
 * what `z.coerce.bigint()` accepted for real inputs, but its input type is exact, so a typed
 * client sees `bigint | number | string` and not `unknown`.
 */
export function integerInput() {
  return z.union([
    z.bigint(),
    z.int().transform((n) => BigInt(n)),
    z
      .string()
      .regex(INTEGER, 'Expected an integer string')
      .transform((s) => BigInt(s)),
  ]);
}

/** A date-time input: a `Date` or a string that `Date` parses. */
export function dateInput() {
  return z.union([
    z.date(),
    z.string().transform((s, ctx) => {
      const d = new Date(s);
      if (Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: 'custom', message: 'Expected a date-time string' });
        return z.NEVER;
      }
      return d;
    }),
  ]);
}

/**
 * A boolean that also reads `"true"` and `"false"`, for `GET` endpoints, whose inputs arrive
 * as query strings.
 */
export function queryBoolean() {
  return z.union([z.boolean(), z.enum(['true', 'false']).transform((s) => s === 'true')]);
}
