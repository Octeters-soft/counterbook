// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import type { SubmissionSubject } from '@counterbook/accounting';
import { settings } from '@counterbook/accounting/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { scope, scopeHierarchy } from '../schema.js';
import { ApprovalRuleInvalid, approvalPredicatesPoint, MAX_CONDITION_DEPTH } from './model.js';
import type { Condition } from './model.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The subject's dimension values that are scopes of this organization. */
export async function subjectScopes(
  ctx: ServiceContext,
  subject: SubmissionSubject,
): Promise<string[]> {
  const ids = [...new Set(Object.values(subject.dimensions).filter((v) => UUID.test(v)))];
  if (ids.length === 0) return [];
  const rows = await ctx.tx
    .select({ id: scope.id })
    .from(scope)
    .where(and(eq(scope.organizationId, ctx.organizationId), inArray(scope.id, ids)));
  return rows.map((r) => r.id);
}

/** Checks a condition's shape beyond its schema: depth and known predicates with valid params. */
export function validateCondition(ctx: ServiceContext, condition: Condition, depth = 1): void {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new ApprovalRuleInvalid({
      reason: `conditions may nest at most ${String(MAX_CONDITION_DEPTH)} levels`,
    });
  }
  if ('all' in condition) {
    for (const c of condition.all) validateCondition(ctx, c, depth + 1);
  } else if ('any' in condition) {
    for (const c of condition.any) validateCondition(ctx, c, depth + 1);
  } else if ('not' in condition) {
    validateCondition(ctx, condition.not, depth + 1);
  } else if ('predicate' in condition) {
    const predicate = ctx
      .extensions(approvalPredicatesPoint)
      .find((p) => p.id === condition.predicate);
    if (!predicate) {
      throw new ApprovalRuleInvalid({ reason: `unknown predicate "${condition.predicate}"` });
    }
    const parsed = predicate.params.safeParse(condition.params ?? {});
    if (!parsed.success) {
      throw new ApprovalRuleInvalid({
        reason: `predicate "${condition.predicate}": ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      });
    }
  }
}

interface Functional {
  readonly currency: string;
  readonly precision: number;
}

/** Evaluates conditions for one subject, caching what it reads. */
export class ConditionEvaluator {
  private functional: Functional | null | undefined;
  private scopes: string[] | undefined;
  private readonly descendants = new Map<string, Set<string>>();

  constructor(
    private readonly ctx: ServiceContext,
    private readonly subject: SubmissionSubject,
  ) {}

  async matches(condition: Condition | null | undefined): Promise<boolean> {
    if (!condition) return true;
    if ('all' in condition) {
      for (const c of condition.all) if (!(await this.matches(c))) return false;
      return true;
    }
    if ('any' in condition) {
      for (const c of condition.any) if (await this.matches(c)) return true;
      return false;
    }
    if ('not' in condition) return !(await this.matches(condition.not));
    if ('amountGte' in condition) {
      const amount = await this.functionalAmount(condition.amountGte);
      return amount === 'unknown' || amount.subject >= amount.threshold;
    }
    if ('amountLt' in condition) {
      const amount = await this.functionalAmount(condition.amountLt);
      return amount === 'unknown' || amount.subject < amount.threshold;
    }
    if ('scopeIn' in condition) {
      const mine = await this.subjectScopes();
      for (const target of condition.scopeIn) {
        if (mine.includes(target)) return true;
        if (condition.includeDescendants) {
          const below = await this.descendantsOf(target);
          if (mine.some((s) => below.has(s))) return true;
        }
      }
      return false;
    }
    if ('dimensionIn' in condition) {
      const value = this.subject.dimensions[condition.dimensionIn.key];
      return value !== undefined && condition.dimensionIn.values.includes(value);
    }
    if ('partyIn' in condition) {
      return this.subject.partyId !== undefined && condition.partyIn.includes(this.subject.partyId);
    }
    const predicate = this.ctx
      .extensions(approvalPredicatesPoint)
      .find((p) => p.id === condition.predicate);
    // A rule naming a predicate whose plugin is gone fails the submission rather than skipping
    // a control.
    if (!predicate) {
      throw new ApprovalRuleInvalid({ reason: `unknown predicate "${condition.predicate}"` });
    }
    const params = predicate.params.safeParse(condition.params ?? {});
    if (!params.success) {
      throw new ApprovalRuleInvalid({ reason: `predicate "${condition.predicate}" params` });
    }
    return predicate.evaluate(this.ctx, this.subject, params.data);
  }

  async subjectScopes(): Promise<string[]> {
    this.scopes ??= await subjectScopes(this.ctx, this.subject);
    return this.scopes;
  }

  /**
   * The subject's amount and the threshold in minor units of the functional currency, or
   * `unknown` when the subject's amount cannot be expressed in it: the condition then counts as
   * true, so the stricter path applies.
   */
  private async functionalAmount(
    threshold: string,
  ): Promise<{ subject: bigint; threshold: bigint } | 'unknown'> {
    const functional = await this.functionalCurrency();
    if (!functional) return 'unknown';
    const minor = new Decimal(threshold).times(new Decimal(10).pow(functional.precision));
    if (!minor.isInteger()) {
      throw new ApprovalRuleInvalid({
        reason: `${threshold} has more decimals than ${functional.currency} allows`,
      });
    }
    const limit = BigInt(minor.toFixed(0));
    if (this.subject.functionalAmount !== undefined) {
      return { subject: this.subject.functionalAmount, threshold: limit };
    }
    if (this.subject.currency === functional.currency) {
      return { subject: this.subject.amount, threshold: limit };
    }
    return 'unknown';
  }

  private async functionalCurrency(): Promise<Functional | null> {
    if (this.functional !== undefined) return this.functional;
    // Platform runs without accounting too; then no amount has a known functional value.
    const installed = (await this.ctx.tx.execute(
      sql`SELECT to_regclass('oc_accounting.settings') IS NOT NULL AS found`,
    )) as unknown as { rows: { found: boolean }[] };
    if (!installed.rows[0]?.found) {
      this.functional = null;
      return null;
    }
    const [row] = await this.ctx.tx
      .select({ currency: settings.functionalCurrency, precision: settings.currencyPrecision })
      .from(settings)
      .where(eq(settings.organizationId, this.ctx.organizationId));
    this.functional = row ?? null;
    return this.functional;
  }

  private async descendantsOf(scopeId: string): Promise<Set<string>> {
    let found = this.descendants.get(scopeId);
    if (!found) {
      const rows = await this.ctx.tx
        .select({ id: scopeHierarchy.descendantId })
        .from(scopeHierarchy)
        .where(
          and(
            eq(scopeHierarchy.organizationId, this.ctx.organizationId),
            eq(scopeHierarchy.ancestorId, scopeId),
          ),
        );
      found = new Set(rows.map((r) => r.id));
      this.descendants.set(scopeId, found);
    }
    return found;
  }
}
