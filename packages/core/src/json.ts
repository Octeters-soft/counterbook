// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { Decimal } from './money.js';

function plain(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Decimal) return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = plain(v);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  return JSON.stringify(plain(value));
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function toWireJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v instanceof Decimal ? v.toString() : v,
  );
}

type Tagged = { $bigint: string } | { $decimal: string } | { $date: string };

export function tag(value: unknown): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() } satisfies Tagged;
  if (value instanceof Decimal) return { $decimal: value.toString() } satisfies Tagged;
  if (value instanceof Date) return { $date: value.toISOString() } satisfies Tagged;
  if (Array.isArray(value)) return value.map(tag);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = tag(v);
    return out;
  }
  return value;
}

export function untag(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(untag);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1) {
      if (typeof obj.$bigint === 'string') return BigInt(obj.$bigint);
      if (typeof obj.$decimal === 'string') return new Decimal(obj.$decimal);
      if (typeof obj.$date === 'string') return new Date(obj.$date);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = untag(v);
    return out;
  }
  return value;
}
