// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { NumberingFormatInvalid } from './errors.js';
import type { NumberingProvider, NumberingRequest } from './points.js';
import { documentNumberCounter } from './schema.js';

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)(?::(\d{1,2}))?\}/g;

export function formatProblems(format: string): string[] {
  const problems: string[] = [];
  let seq = 0;
  for (const m of format.matchAll(PLACEHOLDER)) {
    const [, name, width] = m;
    if (name === 'seq') seq++;
    else if (width !== undefined) problems.push(`only {seq} takes a width, not {${name ?? ''}}`);
  }
  if (seq !== 1) problems.push('the format must contain {seq} exactly once');
  return problems;
}

export function isoDate(date: string | Date | undefined): string {
  if (date === undefined) return new Date().toISOString().slice(0, 10);
  if (typeof date === 'string') return date.slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function tokenValue(
  name: string,
  date: string,
  tokens: Readonly<Record<string, string>>,
  format: string,
): string {
  switch (name) {
    case 'YYYY':
      return date.slice(0, 4);
    case 'YY':
      return date.slice(2, 4);
    case 'MM':
      return date.slice(5, 7);
    case 'DD':
      return date.slice(8, 10);
    default: {
      const value = tokens[name];
      if (value === undefined)
        throw new NumberingFormatInvalid({ format, reason: `no value for {${name}}` });
      return value;
    }
  }
}

export function renderNumber(
  format: string,
  date: string,
  tokens: Readonly<Record<string, string>>,
  seq: bigint,
): string {
  return format.replace(PLACEHOLDER, (_, name: string, width: string | undefined) =>
    name === 'seq'
      ? seq.toString().padStart(Number(width ?? 0), '0')
      : tokenValue(name, date, tokens, format),
  );
}

export function periodKey(
  format: string,
  date: string,
  tokens: Readonly<Record<string, string>>,
): string {
  const parts: string[] = [];
  for (const m of format.matchAll(PLACEHOLDER)) {
    const name = m[1] ?? '';
    if (name === 'seq') continue;
    parts.push(`${name}=${tokenValue(name, date, tokens, format)}`);
  }
  return parts.join(';');
}

export const defaultNumberingProvider: NumberingProvider = {
  async next(request: NumberingRequest): Promise<string> {
    const format = request.series.defaultFormat;
    const key = periodKey(format, request.date, request.tokens);
    const [row] = await request.tx
      .insert(documentNumberCounter)
      .values({
        organizationId: request.organizationId,
        seriesId: request.series.id,
        periodKey: key,
        lastNumber: 1n,
      })
      .onConflictDoUpdate({
        target: [
          documentNumberCounter.organizationId,
          documentNumberCounter.seriesId,
          documentNumberCounter.periodKey,
        ],
        set: { lastNumber: sql`${documentNumberCounter.lastNumber} + 1`, updatedAt: sql`now()` },
      })
      .returning({ value: documentNumberCounter.lastNumber });
    if (!row) throw new Error('number series upsert returned no row');
    return renderNumber(format, request.date, request.tokens, row.value);
  },
};
