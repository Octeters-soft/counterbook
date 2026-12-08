// SPDX-License-Identifier: MIT
import { Decimal } from '@counterbook/core/money';

export interface ConversionEdge {
  readonly fromUnitId: string;
  readonly toUnitId: string;
  readonly factor: string;
}

function pair(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * A conversion as an exact ratio: quantity × num ÷ den. Reverse edges divide instead of
 * multiplying by a rounded reciprocal, so 3 ft → yd is exactly 1.
 */
export interface ConversionRatio {
  readonly num: Decimal;
  readonly den: Decimal;
}

function ratioOf(
  edges: readonly ConversionEdge[],
  fromUnitId: string,
  toUnitId: string,
): ConversionRatio | undefined {
  const one = new Decimal(1);
  if (fromUnitId === toUnitId) return { num: one, den: one };
  const next = new Map<string, { to: string; num: Decimal; den: Decimal }[]>();
  const add = (from: string, to: string, num: Decimal, den: Decimal) => {
    const list = next.get(from) ?? [];
    list.push({ to, num, den });
    next.set(from, list);
  };
  for (const edge of edges) {
    const factor = new Decimal(edge.factor);
    add(edge.fromUnitId, edge.toUnitId, factor, one);
    add(edge.toUnitId, edge.fromUnitId, one, factor);
  }
  const seen = new Set<string>([fromUnitId]);
  let frontier: { id: string; num: Decimal; den: Decimal }[] = [
    { id: fromUnitId, num: one, den: one },
  ];
  while (frontier.length) {
    const following: typeof frontier = [];
    for (const node of frontier) {
      for (const edge of next.get(node.id) ?? []) {
        if (seen.has(edge.to)) continue;
        const num = node.num.mul(edge.num);
        const den = node.den.mul(edge.den);
        if (edge.to === toUnitId) return { num, den };
        seen.add(edge.to);
        following.push({ id: edge.to, num, den });
      }
    }
    frontier = following;
  }
  return undefined;
}

export function applicableEdges(
  globals: readonly ConversionEdge[],
  itemRows: readonly ConversionEdge[],
  ignore?: { fromUnitId: string; toUnitId: string },
): ConversionEdge[] {
  const skip = ignore ? pair(ignore.fromUnitId, ignore.toUnitId) : undefined;
  const overridden = new Set(
    itemRows
      .filter((row) => pair(row.fromUnitId, row.toUnitId) !== skip)
      .map((row) => pair(row.fromUnitId, row.toUnitId)),
  );
  return [
    ...itemRows.filter((row) => pair(row.fromUnitId, row.toUnitId) !== skip),
    ...globals.filter((row) => {
      const key = pair(row.fromUnitId, row.toUnitId);
      return key !== skip && !overridden.has(key);
    }),
  ];
}

export function conversionRatio(
  fromUnitId: string,
  toUnitId: string,
  globals: readonly ConversionEdge[],
  itemRows: readonly ConversionEdge[] = [],
): ConversionRatio | undefined {
  return ratioOf(applicableEdges(globals, itemRows), fromUnitId, toUnitId);
}

export function conversionFactor(
  fromUnitId: string,
  toUnitId: string,
  globals: readonly ConversionEdge[],
  itemRows: readonly ConversionEdge[] = [],
): Decimal | undefined {
  const ratio = conversionRatio(fromUnitId, toUnitId, globals, itemRows);
  return ratio ? ratio.num.div(ratio.den) : undefined;
}

export function pathExists(
  fromUnitId: string,
  toUnitId: string,
  globals: readonly ConversionEdge[],
  itemRows: readonly ConversionEdge[],
  ignore: { fromUnitId: string; toUnitId: string },
): boolean {
  return ratioOf(applicableEdges(globals, itemRows, ignore), fromUnitId, toUnitId) !== undefined;
}
