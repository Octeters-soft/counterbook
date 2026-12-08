// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint, integerInput } from '@counterbook/core';
import type { SubmissionCheck } from '@counterbook/accounting';
import { z } from 'zod';
import { POLICIES, STAGES } from './schema.js';

export const BudgetNotFound = defineError<{ budgetId: string }>('BUDGET_NOT_FOUND', {
  status: 404,
});
export const BudgetExceeded = defineError<{
  budgetId: string;
  lineId: string;
  amount: string;
  available: string;
}>('BUDGET_EXCEEDED', { status: 422 });
export const BudgetLineOverlap = defineError<{ budgetId: string }>('BUDGET_LINE_OVERLAP', {
  status: 422,
});
export const BudgetAccountNotAllowed = defineError<{ accountId: string }>(
  'BUDGET_ACCOUNT_NOT_ALLOWED',
  { status: 422 },
);
export const BudgetRevisionBelowUsed = defineError<{
  lineId: string;
  used: string;
  amount: string;
}>('BUDGET_REVISION_BELOW_USED', { status: 422 });
export const BudgetInvalidTransition = defineError<{
  budgetId: string;
  from: string;
  to: string;
}>('BUDGET_INVALID_TRANSITION', { status: 409 });
export const BudgetInvalid = defineError<{ reason: string }>('BUDGET_INVALID', { status: 422 });
export const BudgetVersionConflict = defineError<{ budgetId: string }>('BUDGET_VERSION_CONFLICT', {
  status: 409,
});
/** A direct write to the budget book that budget did not claim. */
export const BudgetBookProtected = defineError<{ reference: string }>('BUDGET_BOOK_PROTECTED', {
  status: 403,
});

/** A source that reports its own consumption, or that budget must not count. */
export interface ActualSource {
  readonly sourceType: string;
  readonly mode: 'managed' | 'ignore';
}

export const actualSourcesPoint = extensionPoint<ActualSource>('budget.actualSources', {
  cardinality: 'many',
});
export const submissionChecksPoint = extensionPoint<SubmissionCheck>('budget.submissionChecks', {
  cardinality: 'many',
});

export const budgetApproved = defineEvent({
  type: 'budget.budget.approved',
  version: 1,
  schema: z.object({ budgetId: z.string(), version: z.number().int() }),
});

export const budgetRevised = defineEvent({
  type: 'budget.budget.revised',
  version: 1,
  schema: z.object({ budgetId: z.string(), version: z.number().int() }),
});

/** A `warn` policy let a spend through after the line was already short. */
export const budgetExceeded = defineEvent({
  type: 'budget.budget.exceeded',
  version: 1,
  schema: z.object({
    budgetId: z.string(),
    lineId: z.string(),
    stage: z.enum(STAGES),
    amount: z.string(),
    available: z.string(),
  }),
});

export const thresholdCrossed = defineEvent({
  type: 'budget.threshold.crossed',
  version: 1,
  schema: z.object({
    budgetId: z.string(),
    lineId: z.string(),
    monitorId: z.string(),
    threshold: z.string(),
    balance: z.string(),
  }),
});

export const budgetEvents = { budgetApproved, budgetRevised, budgetExceeded, thresholdCrossed };

export const Id = z.uuid();
export const IsoDate = z.iso.date();
export const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
export const PolicyInput = z.object({
  requisition: z.enum(POLICIES),
  order: z.enum(POLICIES),
  actual: z.enum(POLICIES),
});
export const Thresholds = z
  .array(z.number().int().min(1).max(100))
  .max(10)
  .refine((xs) => new Set(xs).size === xs.length, 'duplicate threshold');

export const LineInput = z.object({
  id: Id.optional(),
  accountId: Id,
  amount: integerInput().pipe(z.bigint().nonnegative()),
  dimensions: Dimensions.optional(),
  phasing: z.record(z.string(), integerInput().pipe(z.bigint().nonnegative())).optional(),
});
export type LineInput = z.output<typeof LineInput>;

export const StageInput = z.enum(STAGES);

export const SourceInput = z.object({
  type: z.string().min(1).max(128),
  id: z.string().min(1).max(128),
});
