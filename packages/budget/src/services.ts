// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  Conflict,
  defineService,
  Forbidden,
  integerInput,
  type ServiceContext,
  uuidv7,
} from '@counterbook/core';
import { accountingRef, parseAddress } from '@counterbook/accounting';
import { ledgerRef } from '@counterbook/ledger';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUDGET_BOOK,
  activeCommitments,
  assertLines,
  claim,
  commitPortion,
  consumptionOf,
  enforce,
  figures,
  functionalAsset,
  isControlling,
  lineKey,
  loadChart,
  lockLines,
  matchingLines,
  nextNumber,
  pendingOf,
  placeHold,
  postActual,
  postFunding,
  postingDate,
  spokenFor,
  syncMonitors,
  todayOf,
  usedAddress,
  voidCommitment,
  dayBefore,
} from './engine.js';
import {
  BudgetInvalid,
  BudgetInvalidTransition,
  BudgetNotFound,
  BudgetRevisionBelowUsed,
  BudgetVersionConflict,
  Dimensions,
  Id,
  IsoDate,
  PolicyInput,
  SourceInput,
  StageInput,
  Thresholds,
  budgetApproved,
  budgetRevised,
  submissionChecksPoint,
  type LineInput as Line,
} from './model.js';
import {
  budget,
  budgetLine,
  budgetVersion,
  budgetCommitment,
  budgetPostingPermit,
  type PendingLine,
  type Policy,
  type PolicyAction,
} from './schema.js';

const LineFields = z.object({
  id: Id.optional(),
  accountId: Id,
  amount: integerInput().pipe(z.bigint().positive()),
  dimensions: Dimensions.optional(),
  phasing: z.record(z.string(), integerInput().pipe(z.bigint().nonnegative())).optional(),
});

const DimensionKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/);

const Header = z.object({
  code: z.string().min(1).max(64),
  name: z.string().min(1).max(255),
  from: IsoDate,
  to: IsoDate,
  dimensionKeys: z
    .array(DimensionKey)
    .max(16)
    .refine((keys) => new Set(keys).size === keys.length, 'duplicate dimension key')
    .default([]),
  policy: PolicyInput,
  thresholds: Thresholds.default([]),
  lines: z.array(LineFields).min(1).max(400),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const LineOut = z.object({
  id: z.string(),
  accountId: z.string(),
  dimensions: z.record(z.string(), z.string()),
  amount: z.bigint(),
  phasing: z.record(z.string(), z.string()).nullable(),
});

const BudgetOut = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  number: z.string().nullable(),
  from: z.string(),
  to: z.string(),
  dimensionKeys: z.array(z.string()),
  status: z.enum(['draft', 'submitted', 'approved', 'closed']),
  holdReason: z.string().nullable(),
  version: z.number(),
  rowVersion: z.number(),
  policy: PolicyInput,
  thresholds: z.array(z.number()),
  lines: z.array(LineOut),
});

const BalanceOut = z.object({
  amount: z.string(),
  consumed: z.string(),
  committed: z.string(),
  available: z.string(),
});

const ReportLine = BalanceOut.extend({
  lineId: z.string(),
  accountId: z.string(),
  dimensions: z.record(z.string(), z.string()),
  percentUsed: z.string(),
  byPeriod: z
    .array(
      z.object({
        periodId: z.string(),
        consumed: z.string(),
        phased: z.string().nullable(),
      }),
    )
    .optional(),
});

const ReportOut = z.object({
  budgetId: z.string(),
  lines: z.array(ReportLine).optional(),
  groups: z.array(BalanceOut.extend({ value: z.string(), percentUsed: z.string() })).optional(),
});

const CreateBudgetInput = Header.extend({ id: Id.optional() });
const UpdateDraftInput = Header.extend({ id: Id, rowVersion: z.number().int().positive() });
const BudgetId = z.object({ id: Id, rowVersion: z.number().int().positive().optional() });
const Decision = z.object({
  id: Id,
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().max(500).optional(),
});
const ReviseInput = z.object({
  id: Id,
  rowVersion: z.number().int().positive(),
  lines: z.array(LineFields).min(1).max(400),
  override: z.boolean().optional(),
});
const Spend = z.object({
  date: IsoDate,
  stage: StageInput.optional(),
  accountId: Id,
  amount: integerInput().pipe(z.bigint().positive()),
  dimensions: Dimensions.optional(),
  override: z.boolean().optional(),
});
const CommitInput = z.object({
  date: IsoDate,
  source: SourceInput,
  revision: z.number().int().positive().default(1),
  accountId: Id,
  amount: integerInput().pipe(z.bigint().positive()),
  dimensions: Dimensions.optional(),
  override: z.boolean().optional(),
});
const ConsumeInput = z.object({
  date: IsoDate,
  source: SourceInput,
  accountId: Id,
  amount: integerInput(),
  dimensions: Dimensions.optional(),
  commitment: z
    .object({
      sourceId: z.string().min(1).max(128),
      revision: z.number().int().positive(),
      orderAmount: integerInput().pipe(z.bigint().nonnegative()),
    })
    .optional(),
  override: z.boolean().optional(),
});
const ReleaseInput = z.object({
  sourceId: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  /** Still to be held. The hold drops to this amount and never grows. Omit to release it all. */
  keep: integerInput().pipe(z.bigint().nonnegative()).optional(),
});
const ReverseInput = z.object({
  /** The date the reversal counts on. */
  date: IsoDate,
  source: SourceInput,
  /** The commitment the consumption named, to hold its part again. */
  commitment: z
    .object({
      sourceId: z.string().min(1).max(128),
      revision: z.number().int().positive(),
    })
    .optional(),
});
const ReportInput = z.object({
  budgetId: Id,
  asOf: IsoDate.optional(),
  groupBy: z.string().min(1).max(64).optional(),
  byPeriod: z.boolean().optional(),
});
const ListInput = z.object({
  status: z.enum(['draft', 'submitted', 'approved', 'closed']).optional(),
  code: z.string().optional(),
  limit: z.number().int().positive().max(200).default(50),
});

function hashOf(input: z.output<typeof CreateBudgetInput>): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

async function load(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(budget)
    .where(and(eq(budget.id, id), eq(budget.organizationId, ctx.organizationId)));
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new BudgetNotFound({ budgetId: id });
  return row;
}

async function loadLines(ctx: ServiceContext, budgetId: string) {
  return ctx.tx
    .select()
    .from(budgetLine)
    .where(
      and(eq(budgetLine.budgetId, budgetId), eq(budgetLine.organizationId, ctx.organizationId)),
    );
}

function requireVersion(
  row: { id: string; rowVersion: number },
  expected: number | undefined,
): void {
  if (expected !== undefined && row.rowVersion !== expected) {
    throw new BudgetVersionConflict({ budgetId: row.id });
  }
}

async function document(ctx: ServiceContext, row: typeof budget.$inferSelect) {
  const lines = await loadLines(ctx, row.id);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    number: row.number,
    from: row.fromDate,
    to: row.toDate,
    dimensionKeys: row.dimensionKeys,
    status: row.status,
    holdReason: row.holdReason,
    version: row.approvedVersion,
    rowVersion: row.rowVersion,
    policy: row.policy,
    thresholds: row.thresholds,
    lines: lines
      .filter((l) => !l.isRemoved)
      .map((l) => ({
        id: l.id,
        accountId: l.accountId,
        dimensions: l.dimensions,
        amount: l.amount,
        phasing: l.periodSplit,
      })),
  };
}

async function checks(
  ctx: ServiceContext,
  row: { id: string; number: string | null },
  lines: readonly Line[],
  documentType: string,
): Promise<{ decision: 'proceed' } | { decision: 'hold'; reason?: string }> {
  const settings = await ctx.plugin(accountingRef).getSettings({});
  const subject = {
    documentType,
    documentId: row.id,
    number: row.number,
    amount: lines.reduce((sum, line) => sum + line.amount, 0n),
    currency: settings.functionalCurrency,
    dimensions: {},
    postingDate: await todayOf(ctx),
    createdBy: ctx.actor,
  };
  let held: { decision: 'hold'; reason?: string } | undefined;
  for (const check of ctx.extensions(submissionChecksPoint)) {
    if (check.documentTypes && !check.documentTypes.includes(documentType)) continue;
    const result = await check.check(ctx, subject);
    if (result.decision === 'hold' && !held) held = result;
  }
  return held ?? { decision: 'proceed' };
}

function lineExt(ctx: ServiceContext) {
  return ctx.extensionFields.parse('budget.budget_line', {}).customFields;
}

async function replaceDraftLines(
  ctx: ServiceContext,
  budgetId: string,
  lines: readonly PendingLine[],
): Promise<void> {
  await ctx.tx
    .delete(budgetLine)
    .where(
      and(eq(budgetLine.budgetId, budgetId), eq(budgetLine.organizationId, ctx.organizationId)),
    );
  const customFields = lineExt(ctx);
  await ctx.tx.insert(budgetLine).values(
    lines.map((line) => ({
      id: line.id,
      budgetId,
      organizationId: ctx.organizationId,
      accountId: line.accountId,
      dimensions: line.dimensions,
      amount: BigInt(line.amount),
      periodSplit: line.phasing,
      customFields,
    })),
  );
}

async function snapshot(
  ctx: ServiceContext,
  budgetId: string,
  version: number,
  lines: readonly PendingLine[],
): Promise<void> {
  await ctx.tx.insert(budgetVersion).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    budgetId,
    version,
    lines: [...lines],
  });
}

/** Posts the funding of a first approval and installs its monitors. */
async function fundInitial(
  ctx: ServiceContext,
  row: typeof budget.$inferSelect,
  lines: readonly PendingLine[],
): Promise<void> {
  const asset = await functionalAsset(ctx);
  const date = postingDate(row.fromDate, row.toDate, await todayOf(ctx));
  for (const line of lines) {
    await postFunding(ctx, {
      reference: `budget:approve:${row.id}:${String(row.approvedVersion + 1)}:${line.id}`,
      date,
      asset,
      budgetId: row.id,
      lineId: line.id,
      delta: BigInt(line.amount),
    });
    await syncMonitors(ctx, line.id, BigInt(line.amount), row.thresholds, asset);
  }
  await snapshot(ctx, row.id, row.approvedVersion + 1, lines);
}

/**
 * Applies an approved revision: keeps line ids where the account and dimensions match, posts
 * the funding delta, and refuses a cut below what is already spoken for.
 */
async function applyRevision(
  ctx: ServiceContext,
  row: typeof budget.$inferSelect,
  next: readonly PendingLine[],
  override: boolean,
): Promise<void> {
  const asset = await functionalAsset(ctx);
  const current = await loadLines(ctx, row.id);
  await lockLines(ctx, [...current.map((l) => l.id), ...next.map((l) => l.id)]);
  const byKey = new Map(current.map((l) => [lineKey(l.accountId, l.dimensions), l]));
  const seen = new Set<string>();
  const date = postingDate(row.fromDate, row.toDate, await todayOf(ctx));
  const version = row.approvedVersion + 1;
  for (const line of next) {
    const key = lineKey(line.accountId, line.dimensions);
    seen.add(key);
    const old = byKey.get(key);
    const amount = BigInt(line.amount);
    if (old) {
      const used = await spokenFor(ctx, old.id, asset);
      if (amount < used && !(override && (await ctx.can('budget.override')))) {
        throw new BudgetRevisionBelowUsed({
          lineId: old.id,
          used: used.toString(),
          amount: line.amount,
        });
      }
      if (override && amount < used) {
        await ctx.audit({
          action: 'budget.override',
          entity: { type: 'budget.line', id: old.id },
          data: { used: used.toString(), amount: line.amount },
        });
      }
      await postFunding(ctx, {
        reference: `budget:revise:${row.id}:${String(version)}:${old.id}`,
        date,
        asset,
        budgetId: row.id,
        lineId: old.id,
        delta: amount - old.amount,
      });
      await ctx.tx
        .update(budgetLine)
        .set({ amount, periodSplit: line.phasing, isRemoved: false, updatedAt: new Date() })
        .where(eq(budgetLine.id, old.id));
      line.id = old.id;
      await syncMonitors(ctx, old.id, amount, row.thresholds, asset);
    } else {
      await ctx.tx.insert(budgetLine).values({
        id: line.id,
        budgetId: row.id,
        organizationId: ctx.organizationId,
        accountId: line.accountId,
        dimensions: line.dimensions,
        amount,
        periodSplit: line.phasing,
        customFields: lineExt(ctx),
      });
      await postFunding(ctx, {
        reference: `budget:revise:${row.id}:${String(version)}:${line.id}`,
        date,
        asset,
        budgetId: row.id,
        lineId: line.id,
        delta: amount,
      });
      await syncMonitors(ctx, line.id, amount, row.thresholds, asset);
    }
  }
  for (const old of current) {
    if (old.isRemoved || seen.has(lineKey(old.accountId, old.dimensions))) continue;
    const used = await spokenFor(ctx, old.id, asset);
    if (used !== 0n && !(override && (await ctx.can('budget.override')))) {
      throw new BudgetRevisionBelowUsed({
        lineId: old.id,
        used: used.toString(),
        amount: '0',
      });
    }
    if (override && used !== 0n) {
      await ctx.audit({
        action: 'budget.override',
        entity: { type: 'budget.line', id: old.id },
        data: { used: used.toString(), amount: '0' },
      });
    }
    await postFunding(ctx, {
      reference: `budget:revise:${row.id}:${String(version)}:${old.id}`,
      date,
      asset,
      budgetId: row.id,
      lineId: old.id,
      delta: -old.amount,
    });
    await ctx.tx
      .update(budgetLine)
      .set({ isRemoved: true, amount: 0n, updatedAt: new Date() })
      .where(eq(budgetLine.id, old.id));
    await syncMonitors(ctx, old.id, 0n, [], asset);
  }
  await snapshot(ctx, row.id, version, next);
}

export const createBudget = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: CreateBudgetInput,
  output: BudgetOut,
  async handler(input, ctx) {
    if (input.from > input.to) throw new BudgetInvalid({ reason: 'dates' });
    if (input.id) {
      const [existing] = await ctx.tx
        .select()
        .from(budget)
        .where(and(eq(budget.id, input.id), eq(budget.organizationId, ctx.organizationId)));
      if (existing) {
        if (existing.contentHash !== hashOf(input))
          throw new Conflict({ reason: 'budget content' });
        return document(ctx, existing);
      }
    }
    const [dup] = await ctx.tx
      .select({ id: budget.id })
      .from(budget)
      .where(and(eq(budget.organizationId, ctx.organizationId), eq(budget.code, input.code)));
    if (dup) throw new Conflict({ reason: 'budget code' });
    const id = input.id ?? uuidv7();
    const lines = pendingOf(
      input.lines,
      input.lines.map(() => uuidv7()),
    );
    await assertLines(ctx, {
      budgetId: id,
      dimensionKeys: input.dimensionKeys,
      from: input.from,
      to: input.to,
      lines: input.lines,
    });
    const customFields = ctx.extensionFields.parse(
      'budget.budget',
      input.customFields ?? {},
    ).customFields;
    await ctx.tx.insert(budget).values({
      id,
      organizationId: ctx.organizationId,
      code: input.code,
      name: input.name,
      fromDate: input.from,
      toDate: input.to,
      dimensionKeys: [...input.dimensionKeys],
      policy: input.policy,
      thresholds: [...input.thresholds],
      contentHash: hashOf(input),
      createdBy: ctx.actor,
      customFields,
    });
    await replaceDraftLines(ctx, id, lines);
    await ctx.audit({ action: 'budget.create', entity: { type: 'budget', id } });
    return document(ctx, await load(ctx, id));
  },
});

export const updateDraft = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: UpdateDraftInput,
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    if (row.status !== 'draft') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: 'draft' });
    }
    requireVersion(row, input.rowVersion);
    if (input.from > input.to) throw new BudgetInvalid({ reason: 'dates' });
    await assertLines(ctx, {
      budgetId: row.id,
      dimensionKeys: input.dimensionKeys,
      from: input.from,
      to: input.to,
      lines: input.lines,
    });
    const customFields = ctx.extensionFields.parse(
      'budget.budget',
      input.customFields ?? {},
    ).customFields;
    await ctx.tx
      .update(budget)
      .set({
        code: input.code,
        name: input.name,
        fromDate: input.from,
        toDate: input.to,
        dimensionKeys: [...input.dimensionKeys],
        policy: input.policy,
        thresholds: [...input.thresholds],
        rowVersion: row.rowVersion + 1,
        customFields,
        updatedAt: new Date(),
      })
      .where(eq(budget.id, row.id));
    await replaceDraftLines(
      ctx,
      row.id,
      pendingOf(
        input.lines,
        input.lines.map(() => uuidv7()),
      ),
    );
    await ctx.audit({ action: 'budget.update', entity: { type: 'budget', id: row.id } });
    return document(ctx, await load(ctx, row.id));
  },
});

export const submitBudget = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: BudgetId,
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    requireVersion(row, input.rowVersion);
    if (row.status === 'submitted') return document(ctx, row);
    if (row.status !== 'draft') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: 'submitted' });
    }
    const lines = (await loadLines(ctx, row.id)).filter((l) => !l.isRemoved);
    const number = row.number ?? (await nextNumber(ctx, row.fromDate));
    const result = await checks(
      ctx,
      { id: row.id, number },
      lines.map((l) => ({ accountId: l.accountId, amount: l.amount, dimensions: l.dimensions })),
      'budget.budget',
    );
    if (result.decision === 'hold') {
      await ctx.tx
        .update(budget)
        .set({
          status: 'submitted',
          number,
          holdReason: result.reason ?? null,
          rowVersion: row.rowVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(budget.id, row.id));
      return document(ctx, await load(ctx, row.id));
    }
    const pending = lines.map((l) => ({
      id: l.id,
      accountId: l.accountId,
      dimensions: l.dimensions,
      amount: l.amount.toString(),
      phasing: l.periodSplit,
    }));
    await fundInitial(ctx, row, pending);
    await ctx.tx
      .update(budget)
      .set({
        status: 'approved',
        number,
        holdReason: null,
        approvedVersion: row.approvedVersion + 1,
        rowVersion: row.rowVersion + 1,
        updatedAt: new Date(),
      })
      .where(eq(budget.id, row.id));
    await ctx.emit(budgetApproved, { budgetId: row.id, version: row.approvedVersion + 1 });
    await ctx.audit({ action: 'budget.approve', entity: { type: 'budget', id: row.id } });
    return document(ctx, await load(ctx, row.id));
  },
});

export const resumeBudget = defineService({
  permission: 'budget.approve',
  kind: 'mutation',
  input: Decision,
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    if (row.status !== 'submitted') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: input.decision });
    }
    if (input.decision === 'rejected') {
      await ctx.tx
        .update(budget)
        .set({
          status: row.approvedVersion > 0 ? 'approved' : 'draft',
          holdReason: null,
          pendingRevisionLines: null,
          pendingOverride: false,
          rowVersion: row.rowVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(budget.id, row.id));
      return document(ctx, await load(ctx, row.id));
    }
    if (row.pendingRevisionLines) {
      const next = row.pendingRevisionLines;
      await applyRevision(ctx, row, next, row.pendingOverride);
      await ctx.tx
        .update(budget)
        .set({
          status: 'approved',
          holdReason: null,
          pendingRevisionLines: null,
          pendingOverride: false,
          approvedVersion: row.approvedVersion + 1,
          rowVersion: row.rowVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(budget.id, row.id));
      await ctx.emit(budgetRevised, { budgetId: row.id, version: row.approvedVersion + 1 });
      return document(ctx, await load(ctx, row.id));
    }
    const lines = (await loadLines(ctx, row.id)).filter((l) => !l.isRemoved);
    await fundInitial(
      ctx,
      row,
      lines.map((l) => ({
        id: l.id,
        accountId: l.accountId,
        dimensions: l.dimensions,
        amount: l.amount.toString(),
        phasing: l.periodSplit,
      })),
    );
    await ctx.tx
      .update(budget)
      .set({
        status: 'approved',
        holdReason: null,
        approvedVersion: row.approvedVersion + 1,
        rowVersion: row.rowVersion + 1,
        updatedAt: new Date(),
      })
      .where(eq(budget.id, row.id));
    await ctx.emit(budgetApproved, { budgetId: row.id, version: row.approvedVersion + 1 });
    return document(ctx, await load(ctx, row.id));
  },
});

export const reviseBudget = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: ReviseInput,
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    requireVersion(row, input.rowVersion);
    if (row.status !== 'approved') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: 'approved' });
    }
    await assertLines(ctx, {
      budgetId: row.id,
      dimensionKeys: row.dimensionKeys,
      from: row.fromDate,
      to: row.toDate,
      lines: input.lines,
    });
    const next = pendingOf(
      input.lines,
      input.lines.map(() => uuidv7()),
    );
    const result = await checks(ctx, row, input.lines, 'budget.revision');
    if (result.decision === 'hold') {
      await ctx.tx
        .update(budget)
        .set({
          status: 'submitted',
          holdReason: result.reason ?? null,
          pendingRevisionLines: next,
          pendingOverride: input.override === true,
          rowVersion: row.rowVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(budget.id, row.id));
      return document(ctx, await load(ctx, row.id));
    }
    await applyRevision(ctx, row, next, input.override === true);
    await ctx.tx
      .update(budget)
      .set({
        approvedVersion: row.approvedVersion + 1,
        rowVersion: row.rowVersion + 1,
        updatedAt: new Date(),
      })
      .where(eq(budget.id, row.id));
    await ctx.emit(budgetRevised, { budgetId: row.id, version: row.approvedVersion + 1 });
    await ctx.audit({ action: 'budget.revise', entity: { type: 'budget', id: row.id } });
    return document(ctx, await load(ctx, row.id));
  },
});

/** Weaker means a stage moves down this order: a stop is the strongest control. */
const STRENGTH: Record<PolicyAction, number> = { ignore: 0, warn: 1, stop: 2 };

const STAGE_KEYS = ['requisition', 'order', 'actual'] as const;

export const setBudgetPolicy = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: z.object({
    id: Id,
    rowVersion: z.number().int().positive(),
    policy: PolicyInput,
  }),
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    // A budget with a revision on hold is `submitted`, so it is refused here too.
    if (row.status !== 'approved') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: 'approved' });
    }
    requireVersion(row, input.rowVersion);
    // Raising a control needs only `budget.write`. Lowering one has no approval step of its
    // own, so it needs the permission that approves budgets.
    const weakens = STAGE_KEYS.some(
      (stage) => STRENGTH[input.policy[stage]] < STRENGTH[row.policy[stage]],
    );
    if (weakens && !ctx.internal && !(await ctx.can('budget.approve'))) {
      throw new Forbidden({ permission: 'budget.approve', service: ctx.service });
    }
    await ctx.tx
      .update(budget)
      .set({ policy: input.policy, rowVersion: row.rowVersion + 1, updatedAt: new Date() })
      .where(eq(budget.id, row.id));
    await ctx.audit({
      action: 'budget.policy',
      entity: { type: 'budget', id: row.id },
      data: { from: row.policy, to: input.policy },
    });
    return document(ctx, await load(ctx, row.id));
  },
});

export const closeBudget = defineService({
  permission: 'budget.approve',
  kind: 'mutation',
  input: BudgetId,
  output: BudgetOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.id);
    requireVersion(row, input.rowVersion);
    if (row.status !== 'approved') {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: row.status, to: 'closed' });
    }
    if ((await activeCommitments(ctx, row.id)) > 0) {
      throw new BudgetInvalidTransition({ budgetId: row.id, from: 'approved', to: 'closed' });
    }
    const asset = await functionalAsset(ctx);
    for (const line of await loadLines(ctx, row.id)) {
      await syncMonitors(ctx, line.id, 0n, [], asset);
    }
    await ctx.tx
      .update(budget)
      .set({ status: 'closed', rowVersion: row.rowVersion + 1, updatedAt: new Date() })
      .where(eq(budget.id, row.id));
    await ctx.audit({ action: 'budget.close', entity: { type: 'budget', id: row.id } });
    return document(ctx, await load(ctx, row.id));
  },
});

function dims(input: { dimensions?: Record<string, string> | undefined }): Record<string, string> {
  return input.dimensions ?? {};
}

async function lockedMatches(
  ctx: ServiceContext,
  input: { date: string; accountId: string; dimensions: Record<string, string> },
) {
  let matches = await matchingLines(ctx, input);
  for (let i = 0; i < 4; i++) {
    await lockLines(
      ctx,
      matches.map((m) => m.lineId),
    );
    const again = await matchingLines(ctx, input);
    const same =
      again.length === matches.length && again.every((m, n) => m.lineId === matches[n]?.lineId);
    matches = again;
    if (same) return matches;
  }
  return matches;
}

export const check = defineService({
  permission: 'budget.read',
  kind: 'mutation',
  input: Spend,
  output: z.object({
    matches: z.array(
      BalanceOut.extend({
        budgetId: z.string(),
        lineId: z.string(),
        accountId: z.string(),
        policy: PolicyInput,
      }),
    ),
  }),
  async handler(input, ctx) {
    const matches = await lockedMatches(ctx, {
      date: input.date,
      accountId: input.accountId,
      dimensions: dims(input),
    });
    const asset = await functionalAsset(ctx);
    const stage = input.stage ?? 'requisition';
    const out = [];
    for (const match of matches) {
      await enforce(ctx, {
        stage,
        policy: match.policy,
        budgetId: match.budgetId,
        lineId: match.lineId,
        amount: input.amount,
        asset,
        override: input.override === true,
        strict: true,
      });
      const balance = await figures(ctx, match.lineId, asset);
      out.push({ ...match, ...stringify(balance) });
    }
    return { matches: out };
  },
});

export const commit = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: CommitInput,
  output: z.object({
    holds: z.array(z.object({ lineId: z.string(), holdId: z.string(), amount: z.bigint() })),
  }),
  async handler(input, ctx) {
    const matches = await lockedMatches(ctx, {
      date: input.date,
      accountId: input.accountId,
      dimensions: dims(input),
    });
    const asset = await functionalAsset(ctx);
    const holds = [];
    for (const match of matches) {
      const reference = `budget:hold:${input.source.id}:${String(input.revision)}:${match.lineId}`;
      const [existing] = await ctx.tx
        .select()
        .from(budgetCommitment)
        .where(
          and(
            eq(budgetCommitment.organizationId, ctx.organizationId),
            eq(budgetCommitment.sourceId, input.source.id),
            eq(budgetCommitment.revision, input.revision),
            eq(budgetCommitment.budgetLineId, match.lineId),
          ),
        );
      if (existing) {
        if (existing.amount !== input.amount) throw new Conflict({ reason: 'budget reference' });
        holds.push({ lineId: match.lineId, holdId: existing.holdId, amount: existing.amount });
        continue;
      }
      await enforce(ctx, {
        stage: 'order',
        policy: match.policy,
        budgetId: match.budgetId,
        lineId: match.lineId,
        amount: input.amount,
        asset,
        override: input.override === true,
        strict: true,
      });
      const holdId = await placeHold(ctx, {
        reference,
        date: input.date,
        asset,
        budgetId: match.budgetId,
        lineId: match.lineId,
        amount: input.amount,
        sourceId: input.source.id,
      });
      await ctx.tx.insert(budgetCommitment).values({
        id: uuidv7(),
        organizationId: ctx.organizationId,
        budgetId: match.budgetId,
        budgetLineId: match.lineId,
        sourceType: input.source.type,
        sourceId: input.source.id,
        revision: input.revision,
        amount: input.amount,
        holdId,
        reference,
      });
      holds.push({ lineId: match.lineId, holdId, amount: input.amount });
    }
    return { holds };
  },
});

export const consume = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: ConsumeInput,
  output: z.object({ lines: z.array(z.string()) }),
  async handler(input, ctx) {
    const matches = await lockedMatches(ctx, {
      date: input.date,
      accountId: input.accountId,
      dimensions: dims(input),
    });
    const asset = await functionalAsset(ctx);
    for (const match of matches) {
      const order = input.commitment
        ? await findCommitment(ctx, input.commitment, match.lineId)
        : undefined;
      const reference = `budget:commit:${input.source.type}:${input.source.id}:${match.lineId}`;
      let reserved = 0n;
      if (order) {
        const wanted = input.commitment?.orderAmount ?? 0n;
        const done = await usedBy(ctx, reference, match.lineId);
        if (done === undefined) {
          const open = await heldBy(ctx, order);
          reserved = open < wanted ? open : wanted;
          if (reserved > 0n) {
            await commitPortion(ctx, {
              holdId: order.holdId,
              reference,
              date: input.date,
              asset,
              amount: reserved,
              budgetId: match.budgetId,
              lineId: match.lineId,
            });
          }
        } else {
          // A replay takes what it took before, whatever the hold holds now.
          if (done > wanted) throw new Conflict({ reason: 'budget reference' });
          reserved = done;
        }
      }
      const actual = input.amount - reserved;
      await enforce(ctx, {
        stage: 'actual',
        policy: match.policy,
        budgetId: match.budgetId,
        lineId: match.lineId,
        amount: actual,
        asset,
        override: input.override === true,
        strict: true,
      });
      await postActual(ctx, {
        reference: `budget:consume:${input.source.type}:${input.source.id}:${match.lineId}`,
        date: input.date,
        asset,
        budgetId: match.budgetId,
        lineId: match.lineId,
        amount: actual,
      });
      if (order) await closeIfSpent(ctx, order);
    }
    return { lines: matches.map((m) => m.lineId) };
  },
});

async function findCommitment(
  ctx: ServiceContext,
  source: { sourceId: string; revision: number },
  lineId: string,
) {
  const [row] = await ctx.tx
    .select()
    .from(budgetCommitment)
    .where(
      and(
        eq(budgetCommitment.organizationId, ctx.organizationId),
        eq(budgetCommitment.sourceId, source.sourceId),
        eq(budgetCommitment.revision, source.revision),
        eq(budgetCommitment.budgetLineId, lineId),
      ),
    );
  return row;
}

/** What a commitment's hold still holds: nothing once it is spent or released. */
async function heldBy(
  ctx: ServiceContext,
  row: typeof budgetCommitment.$inferSelect,
): Promise<bigint> {
  const hold = await ctx.plugin(ledgerRef).getHold({ id: row.holdId });
  if (hold?.status !== 'pending') return 0n;
  const used = usedAddress(row.budgetLineId);
  return hold.entries.find((e) => e.account === used)?.remaining ?? 0n;
}

/** What the budget-book transaction with this reference put on a line's used side. */
async function usedBy(
  ctx: ServiceContext,
  reference: string,
  lineId: string,
): Promise<bigint | undefined> {
  const tx = await ctx.plugin(ledgerRef).getTransactionByReference({
    book: BUDGET_BOOK,
    reference,
  });
  return tx?.entries.find((e) => e.account === usedAddress(lineId))?.amount;
}

/**
 * Holds `amount` for a commitment in place of the `open` it holds now. The ledger cannot
 * change a hold, so it is voided and placed again. No policy: it was approved before.
 */
async function rehold(
  ctx: ServiceContext,
  row: typeof budgetCommitment.$inferSelect,
  open: bigint,
  amount: bigint,
): Promise<void> {
  const date = await todayOf(ctx);
  if (open > 0n) {
    await voidCommitment(ctx, {
      holdId: row.holdId,
      reference: `budget:release:${row.holdId}`,
      date,
    });
  }
  const holdId =
    amount > 0n
      ? await placeHold(ctx, {
          reference: `budget:keep:${row.holdId}`,
          date,
          asset: await functionalAsset(ctx),
          budgetId: row.budgetId,
          lineId: row.budgetLineId,
          amount,
          sourceId: row.sourceId,
        })
      : undefined;
  await ctx.tx
    .update(budgetCommitment)
    .set({
      ...(holdId ? { holdId, status: 'active' } : { status: 'closed' }),
      updatedAt: new Date(),
    })
    .where(eq(budgetCommitment.id, row.id));
}

/** The budget lines a consumption of this source wrote to, whatever matches it today. */
async function consumedLines(ctx: ServiceContext, key: string) {
  const committed = `budget:commit:${key}:`;
  const actual = `budget:consume:${key}:`;
  return ctx.tx
    .selectDistinct({
      lineId: budgetLine.id,
      budgetId: budgetLine.budgetId,
      removed: budgetLine.isRemoved,
      status: budget.status,
      version: budget.approvedVersion,
    })
    .from(budgetLine)
    .innerJoin(budget, eq(budget.id, budgetLine.budgetId))
    .innerJoin(
      budgetPostingPermit,
      and(
        eq(budgetPostingPermit.organizationId, budgetLine.organizationId),
        sql`${budgetPostingPermit.reference} in (${committed}::text || ${budgetLine.id}::text, ${actual}::text || ${budgetLine.id}::text)`,
      ),
    )
    .where(eq(budgetLine.organizationId, ctx.organizationId))
    .orderBy(budgetLine.id);
}

export const reverseConsumption = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: ReverseInput,
  output: z.object({ lines: z.array(z.string()) }),
  async handler(input, ctx) {
    const key = `${input.source.type}:${input.source.id}`;
    const lines = await consumedLines(ctx, key);
    await lockLines(
      ctx,
      lines.map((l) => l.lineId),
    );
    const asset = await functionalAsset(ctx);
    const reversed = [];
    for (const line of lines) {
      const reference = `budget:reverse:${key}:${line.lineId}`;
      const [done] = await ctx.tx
        .select()
        .from(budgetPostingPermit)
        .where(
          and(
            eq(budgetPostingPermit.organizationId, ctx.organizationId),
            eq(budgetPostingPermit.reference, reference),
          ),
        );
      if (done) continue;
      await claim(ctx, reference);
      const taken = (await usedBy(ctx, `budget:commit:${key}:${line.lineId}`, line.lineId)) ?? 0n;
      const actual = (await usedBy(ctx, `budget:consume:${key}:${line.lineId}`, line.lineId)) ?? 0n;
      await postActual(ctx, {
        reference,
        date: input.date,
        asset,
        budgetId: line.budgetId,
        lineId: line.lineId,
        amount: -(taken + actual),
      });
      reversed.push(line.lineId);
      // A closed budget or a removed line takes no new hold: only its history is corrected.
      if (!input.commitment || taken === 0n) continue;
      if (line.removed || !isControlling(line.status, line.version)) continue;
      const row = await findCommitment(ctx, input.commitment, line.lineId);
      if (!row) continue;
      const open = await heldBy(ctx, row);
      await rehold(ctx, row, open, open + taken);
    }
    return { lines: reversed };
  },
});

async function closeIfSpent(
  ctx: ServiceContext,
  row: typeof budgetCommitment.$inferSelect,
): Promise<void> {
  const hold = await ctx.plugin(ledgerRef).getHold({ id: row.holdId });
  if (hold && hold.status === 'pending') return;
  await ctx.tx
    .update(budgetCommitment)
    .set({ status: 'closed', updatedAt: new Date() })
    .where(eq(budgetCommitment.id, row.id));
}

export const releaseCommitment = defineService({
  permission: 'budget.write',
  kind: 'mutation',
  input: ReleaseInput,
  output: z.object({ released: z.number() }),
  async handler(input, ctx) {
    const rows = await ctx.tx
      .select()
      .from(budgetCommitment)
      .where(
        and(
          eq(budgetCommitment.organizationId, ctx.organizationId),
          eq(budgetCommitment.sourceId, input.sourceId),
          eq(budgetCommitment.revision, input.revision),
          eq(budgetCommitment.status, 'active'),
        ),
      );
    await lockLines(
      ctx,
      rows.map((r) => r.budgetLineId),
    );
    const keep = input.keep ?? 0n;
    let released = 0;
    for (const row of rows) {
      const open = await heldBy(ctx, row);
      if (keep > 0n && open <= keep) continue;
      await rehold(ctx, row, open, keep);
      released += 1;
    }
    return { released };
  },
});

function stringify(f: { amount: bigint; consumed: bigint; committed: bigint; available: bigint }) {
  return {
    amount: f.amount.toString(),
    consumed: f.consumed.toString(),
    committed: f.committed.toString(),
    available: f.available.toString(),
  };
}

function percent(consumed: bigint, committed: bigint, amount: bigint): string {
  if (amount === 0n) return '0.00';
  const points = ((consumed + committed) * 10000n) / amount;
  const whole = points / 100n;
  const frac = (points % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${frac}`;
}

export const budgetReport = defineService({
  permission: 'budget.read',
  kind: 'query',
  input: ReportInput,
  output: ReportOut,
  async handler(input, ctx) {
    const row = await load(ctx, input.budgetId, false);
    if (input.groupBy && !row.dimensionKeys.includes(input.groupBy)) {
      throw new BudgetInvalid({ reason: 'groupBy' });
    }
    const asset = await functionalAsset(ctx);
    const lines = (await loadLines(ctx, row.id)).filter((l) => !l.isRemoved);
    const periods = input.byPeriod
      ? await ctx.plugin(accountingRef).listPeriods({ from: row.fromDate, to: row.toDate })
      : [];
    const reported = [];
    for (const line of lines) {
      const balance = await figures(ctx, line.id, asset, input.asOf);
      const byPeriod = [];
      for (const period of periods) {
        const end = await figures(ctx, line.id, asset, period.endDate);
        const before = await figures(ctx, line.id, asset, dayBefore(period.startDate));
        byPeriod.push({
          periodId: period.id,
          consumed: (end.consumed - before.consumed).toString(),
          phased: line.periodSplit?.[period.id] ?? null,
        });
      }
      reported.push({
        lineId: line.id,
        accountId: line.accountId,
        dimensions: line.dimensions,
        ...stringify(balance),
        percentUsed: percent(balance.consumed, balance.committed, balance.amount),
        ...(input.byPeriod ? { byPeriod } : {}),
      });
    }
    if (!input.groupBy) return { budgetId: row.id, lines: reported };
    const groups = new Map<
      string,
      { amount: bigint; consumed: bigint; committed: bigint; available: bigint }
    >();
    for (const line of reported) {
      const key = line.dimensions[input.groupBy] ?? '';
      const acc = groups.get(key) ?? { amount: 0n, consumed: 0n, committed: 0n, available: 0n };
      groups.set(key, {
        amount: acc.amount + BigInt(line.amount),
        consumed: acc.consumed + BigInt(line.consumed),
        committed: acc.committed + BigInt(line.committed),
        available: acc.available + BigInt(line.available),
      });
    }
    return {
      budgetId: row.id,
      groups: [...groups].map(([value, balance]) => ({
        value,
        ...stringify(balance),
        percentUsed: percent(balance.consumed, balance.committed, balance.amount),
      })),
    };
  },
});

export const getBudget = defineService({
  permission: 'budget.read',
  kind: 'query',
  input: z.object({ id: Id }),
  output: BudgetOut,
  async handler(input, ctx) {
    return document(ctx, await load(ctx, input.id, false));
  },
});

export const listBudgets = defineService({
  permission: 'budget.read',
  kind: 'query',
  input: ListInput,
  output: z.object({ budgets: z.array(BudgetOut) }),
  async handler(input, ctx) {
    const filters = [eq(budget.organizationId, ctx.organizationId)];
    if (input.status) filters.push(eq(budget.status, input.status));
    if (input.code) filters.push(eq(budget.code, input.code));
    const rows = await ctx.tx
      .select()
      .from(budget)
      .where(and(...filters))
      .orderBy(desc(budget.createdAt))
      .limit(input.limit);
    const out = [];
    for (const row of rows) out.push(await document(ctx, row));
    return { budgets: out };
  },
});

/**
 * Counts one general-ledger transaction against every budget it matches. Called from the
 * synchronous listener, so a `stop` rolls the journal back with it.
 */
export async function consumeGl(
  ctx: ServiceContext,
  tx: {
    id: string;
    effectiveDate: string;
    entries: readonly {
      account: string;
      asset: string;
      amount: bigint;
      dimensions?: Record<string, string>;
    }[];
  },
): Promise<void> {
  const asset = await functionalAsset(ctx);
  const chart = await loadChart(ctx);
  const spend: { accountId: string; dimensions: Record<string, string>; amount: bigint }[] = [];
  for (const entry of tx.entries) {
    if (entry.asset !== asset) continue;
    const parsed = parseAddress(entry.account);
    if (!parsed) continue;
    const account = chart.byId.get(parsed.accountId);
    if (!account) continue;
    const amount = consumptionOf(account.type, entry.amount);
    if (amount === 0n) continue;
    spend.push({ accountId: parsed.accountId, dimensions: entry.dimensions ?? {}, amount });
  }
  const wanted = new Set<string>();
  for (const row of spend) {
    const matches = await matchingLines(ctx, {
      date: tx.effectiveDate,
      accountId: row.accountId,
      dimensions: row.dimensions,
    });
    for (const match of matches) wanted.add(match.lineId);
  }
  await lockLines(ctx, [...wanted]);
  const hits = new Map<string, { budgetId: string; policy: Policy; amount: bigint }>();
  for (const row of spend) {
    const matches = await matchingLines(ctx, {
      date: tx.effectiveDate,
      accountId: row.accountId,
      dimensions: row.dimensions,
    });
    for (const match of matches) {
      const hit = hits.get(match.lineId);
      hits.set(match.lineId, {
        budgetId: match.budgetId,
        policy: match.policy,
        amount: (hit?.amount ?? 0n) + row.amount,
      });
    }
  }
  const override = await ctx.can('budget.override');
  for (const lineId of [...hits.keys()].sort()) {
    const hit = hits.get(lineId);
    if (!hit || hit.amount === 0n) continue;
    await enforce(ctx, {
      stage: 'actual',
      policy: hit.policy,
      budgetId: hit.budgetId,
      lineId,
      amount: hit.amount,
      asset,
      override,
      strict: false,
    });
    await postActual(ctx, {
      reference: `budget:gl:${tx.id}:${lineId}`,
      date: tx.effectiveDate,
      asset,
      budgetId: hit.budgetId,
      lineId,
      amount: hit.amount,
    });
  }
}

export const services = {
  createBudget,
  updateDraft,
  submitBudget,
  resumeBudget,
  reviseBudget,
  setBudgetPolicy,
  closeBudget,
  check,
  commit,
  consume,
  reverseConsumption,
  releaseCommitment,
  budgetReport,
  getBudget,
  listBudgets,
};
