// SPDX-License-Identifier: MIT
import { defineService, Forbidden, NotFound, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { currencyCode } from '@counterbook/core/money';
import { and, asc, desc, eq, gte, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { txCache } from './cache.js';
import { assertProviders } from './tax.js';
import type { SettingsRow } from './cache.js';
import { addDays, addMonths, isTimeZone, isValidDay } from './dates.js';
import {
  AccountingFiscalYearInvalid,
  AccountingInvalidState,
  AccountingNotSetUp,
  AccountingPeriodNotFound,
  AccountingPeriodOrder,
  AccountingSettingsLocked,
  IsoDate,
  fiscalPeriodStatusHistoryd,
} from './model.js';
import type { PeriodState } from './model.js';
import {
  fiscalPeriod,
  fiscalYear,
  postedEntry,
  PERIOD_STATES,
  fiscalPeriodStatusHistory,
  settings,
} from './schema.js';

export async function loadSettings(ctx: ServiceContext): Promise<SettingsRow | null> {
  const cache = txCache(ctx);
  if (cache.settings !== undefined) return cache.settings;
  const [row] = await ctx.tx
    .select()
    .from(settings)
    .where(eq(settings.organizationId, ctx.organizationId));
  cache.settings = row ?? null;
  return cache.settings;
}

export async function requireSettings(ctx: ServiceContext): Promise<SettingsRow> {
  const s = await loadSettings(ctx);
  if (!s) throw new AccountingNotSetUp();
  return s;
}

export function functionalAsset(s: SettingsRow): string {
  return `${s.functionalCurrency}/${s.currencyPrecision}`;
}

export type PeriodRow = typeof fiscalPeriod.$inferSelect;
export type FiscalYearRow = typeof fiscalYear.$inferSelect;

export async function findPeriod(
  ctx: ServiceContext,
  date: string,
  lock?: 'share' | 'update',
): Promise<PeriodRow | undefined> {
  const q = ctx.tx
    .select()
    .from(fiscalPeriod)
    .where(
      and(
        eq(fiscalPeriod.organizationId, ctx.organizationId),
        lte(fiscalPeriod.startDate, date),
        gte(fiscalPeriod.endDate, date),
      ),
    )
    .limit(1);
  const [row] = lock ? await q.for(lock) : await q;
  return row;
}

export async function requirePeriod(ctx: ServiceContext, date: string): Promise<PeriodRow> {
  const p = await findPeriod(ctx, date);
  if (!p) throw new AccountingPeriodNotFound({ date });
  return p;
}

export async function fiscalYearOf(ctx: ServiceContext, id: string): Promise<FiscalYearRow> {
  const [fy] = await ctx.tx
    .select()
    .from(fiscalYear)
    .where(and(eq(fiscalYear.organizationId, ctx.organizationId), eq(fiscalYear.id, id)));
  if (!fy) throw new NotFound({ entity: 'accounting.fiscalYear', id });
  return fy;
}

export async function fiscalYearAt(
  ctx: ServiceContext,
  date: string,
): Promise<FiscalYearRow | undefined> {
  const [fy] = await ctx.tx
    .select()
    .from(fiscalYear)
    .where(
      and(
        eq(fiscalYear.organizationId, ctx.organizationId),
        lte(fiscalYear.startDate, date),
        gte(fiscalYear.endDate, date),
      ),
    );
  return fy;
}

export const SettingsOutput = z.object({
  functionalCurrency: z.string(),
  currencyPrecision: z.number().int(),
  functionalAsset: z.string(),
  timezone: z.string(),
  fiscalYearStart: z.object({ month: z.number().int(), day: z.number().int() }),
  creditLimitPolicy: z.enum(['off', 'warn', 'block']),
  taxProviderId: z.string().nullable(),
  withholdingProviderId: z.string().nullable(),
  maxFutureDays: z.number().int().nullable(),
  backdateLimitDays: z.number().int().nullable(),
  chartOfAccountsTemplateId: z.string().nullable(),
});

function settingsOutput(s: SettingsRow): z.input<typeof SettingsOutput> {
  return {
    functionalCurrency: s.functionalCurrency,
    currencyPrecision: s.currencyPrecision,
    functionalAsset: functionalAsset(s),
    timezone: s.timezone,
    fiscalYearStart: { month: s.fiscalYearStartMonth, day: s.fiscalYearStartDay },
    creditLimitPolicy: s.creditLimitPolicy,
    taxProviderId: s.taxProviderId,
    withholdingProviderId: s.withholdingProviderId,
    maxFutureDays: s.maxFutureDays,
    backdateLimitDays: s.backdateLimitDays,
    chartOfAccountsTemplateId: s.chartOfAccountsTemplateId,
  };
}

const PeriodOutput = z.object({
  id: z.string(),
  fiscalYearId: z.string(),
  fiscalYearCode: z.string(),
  number: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  state: z.enum(PERIOD_STATES),
});

const FiscalYearOutput = z.object({
  id: z.string(),
  code: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  status: z.enum(['open', 'closed']),
  periods: z.array(PeriodOutput),
});

const SetupInput = z
  .object({
    functionalCurrency: currencyCode(),
    currencyPrecision: z.number().int().min(0).max(6),
    timezone: z.string().refine(isTimeZone, 'Expected an IANA time zone'),
    fiscalYearStart: z
      .object({ month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31) })
      .refine((v) => isValidDay(v.month, v.day), 'Not a valid day of that month'),
    creditLimitPolicy: z.enum(['off', 'warn', 'block']),
    taxProviderId: z.string().min(1).max(128).nullable().optional(),
    withholdingProviderId: z.string().min(1).max(128).nullable().optional(),
    maxFutureDays: z.number().int().min(0).max(36_500).nullable().optional(),
    backdateLimitDays: z.number().int().min(0).max(36_500).nullable().optional(),
  })
  .strict();

const PeriodLayout = z.union([
  z.literal('monthly'),
  z.object({
    periods: z
      .array(z.object({ endDate: IsoDate }))
      .min(1)
      .max(53),
  }),
]);

async function hasPostedEntries(ctx: ServiceContext): Promise<boolean> {
  const rows = await ctx.tx
    .select({ id: postedEntry.id })
    .from(postedEntry)
    .where(eq(postedEntry.organizationId, ctx.organizationId))
    .limit(1);
  return rows.length > 0;
}

async function loadYear(
  ctx: ServiceContext,
  id: string,
): Promise<z.input<typeof FiscalYearOutput>> {
  const fy = await fiscalYearOf(ctx, id);
  const periods = await ctx.tx
    .select()
    .from(fiscalPeriod)
    .where(eq(fiscalPeriod.fiscalYearId, id))
    .orderBy(asc(fiscalPeriod.number));
  return {
    id: fy.id,
    code: fy.code,
    startDate: fy.startDate,
    endDate: fy.endDate,
    status: fy.status,
    periods: periods.map((p) => ({ ...periodFields(p), fiscalYearCode: fy.code })),
  };
}

function periodFields(p: PeriodRow) {
  return {
    id: p.id,
    fiscalYearId: p.fiscalYearId,
    number: p.number,
    startDate: p.startDate,
    endDate: p.endDate,
    state: p.status,
  };
}

function layoutPeriods(
  startDate: string,
  layout: z.output<typeof PeriodLayout>,
): { startDate: string; endDate: string }[] {
  if (layout === 'monthly') {
    return Array.from({ length: 12 }, (_, i) => ({
      startDate: addMonths(startDate, i),
      endDate: addDays(addMonths(startDate, i + 1), -1),
    }));
  }
  const out: { startDate: string; endDate: string }[] = [];
  let start = startDate;
  for (const p of layout.periods) {
    if (p.endDate < start) {
      throw new AccountingFiscalYearInvalid({ reason: 'period_end_before_start' });
    }
    out.push({ startDate: start, endDate: p.endDate });
    start = addDays(p.endDate, 1);
  }
  return out;
}

async function changeState(
  ctx: ServiceContext,
  period: PeriodRow,
  to: PeriodState,
  reason: string | undefined,
): Promise<void> {
  await ctx.tx
    .update(fiscalPeriod)
    .set({ status: to, updatedAt: new Date() })
    .where(eq(fiscalPeriod.id, period.id));
  await ctx.tx.insert(fiscalPeriodStatusHistory).values({
    id: uuidv7(),
    organizationId: ctx.organizationId,
    periodId: period.id,
    fromStatus: period.status,
    toStatus: to,
    reason: reason ?? null,
    actor: ctx.actor,
  });
  await ctx.audit({
    action: 'accounting.period.stateChanged',
    entity: { type: 'accounting.period', id: period.id },
    data: { from: period.status, to, reason: reason ?? null },
  });
  await ctx.emit(fiscalPeriodStatusHistoryd, {
    periodId: period.id,
    fiscalYearId: period.fiscalYearId,
    from: period.status,
    to,
  });
}

/**
 * Serializes changes to an organization's fiscal calendar (creating years, closing and reopening
 * periods, closing years). Their checks read other periods and years, so without one lock two
 * changes could each pass and together break the ordering rules. Take it before any row lock.
 */
export async function lockCalendar(ctx: ServiceContext): Promise<void> {
  const key = JSON.stringify(['accounting.calendar', ctx.organizationId]);
  await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

async function lockPeriod(ctx: ServiceContext, periodId: string): Promise<PeriodRow> {
  const [p] = await ctx.tx
    .select()
    .from(fiscalPeriod)
    .where(and(eq(fiscalPeriod.organizationId, ctx.organizationId), eq(fiscalPeriod.id, periodId)))
    .for('update');
  if (!p) throw new NotFound({ entity: 'accounting.period', id: periodId });
  return p;
}

const RANK: Record<PeriodState, number> = { open: 0, softClosed: 1, hardClosed: 2 };

export const calendarServices = {
  setup: defineService({
    input: SetupInput,
    output: SettingsOutput,
    permission: 'accounting.setup',
    kind: 'mutation',
    async handler(input, ctx) {
      assertProviders(ctx, input);
      const existing = await loadSettings(ctx);
      if (
        existing &&
        (existing.functionalCurrency !== input.functionalCurrency ||
          existing.currencyPrecision !== input.currencyPrecision) &&
        (await hasPostedEntries(ctx))
      ) {
        throw new AccountingSettingsLocked({
          field:
            existing.functionalCurrency !== input.functionalCurrency
              ? 'functionalCurrency'
              : 'currencyPrecision',
        });
      }
      const values = {
        functionalCurrency: input.functionalCurrency,
        currencyPrecision: input.currencyPrecision,
        timezone: input.timezone,
        fiscalYearStartMonth: input.fiscalYearStart.month,
        fiscalYearStartDay: input.fiscalYearStart.day,
        creditLimitPolicy: input.creditLimitPolicy,
        taxProviderId: input.taxProviderId ?? null,
        withholdingProviderId: input.withholdingProviderId ?? null,
        maxFutureDays: input.maxFutureDays ?? null,
        backdateLimitDays: input.backdateLimitDays ?? null,
      };
      const [row] = await ctx.tx
        .insert(settings)
        .values({ organizationId: ctx.organizationId, ...values })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: { ...values, updatedAt: new Date() },
        })
        .returning();
      if (!row) throw new AccountingNotSetUp();
      txCache(ctx).settings = row;
      await ctx.audit({
        action: 'accounting.setup',
        entity: { type: 'accounting.settings', id: ctx.organizationId },
        data: { ...values },
      });
      return settingsOutput(row);
    },
  }),

  getSettings: defineService({
    input: z.object({}),
    output: SettingsOutput,
    permission: 'accounting.read',
    kind: 'query',
    async handler(_input, ctx) {
      return settingsOutput(await requireSettings(ctx));
    },
  }),

  createFiscalYear: defineService({
    input: z.object({
      code: z.string().trim().min(1).max(32),
      startDate: IsoDate,
      layout: PeriodLayout,
    }),
    output: FiscalYearOutput,
    permission: 'accounting.period.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await lockCalendar(ctx);
      const s = await requireSettings(ctx);
      if (input.layout === 'monthly') {
        const [, month, day] = input.startDate.split('-').map(Number);
        if (month !== s.fiscalYearStartMonth || day !== s.fiscalYearStartDay) {
          throw new AccountingFiscalYearInvalid({ reason: 'start_not_fiscal_year_start' });
        }
      }
      const periods = layoutPeriods(input.startDate, input.layout);
      const endDate = periods.at(-1)?.endDate ?? input.startDate;
      const years = await ctx.tx
        .select()
        .from(fiscalYear)
        .where(eq(fiscalYear.organizationId, ctx.organizationId))
        .orderBy(asc(fiscalYear.startDate))
        .for('update');
      const taken = years.find((y) => y.code === input.code);
      if (taken) {
        // The code is the year's key: the same year again replays it.
        const year = await loadYear(ctx, taken.id);
        const same =
          taken.startDate === input.startDate &&
          taken.endDate === endDate &&
          year.periods.length === periods.length &&
          year.periods.every((p, i) => {
            const planned = periods[i];
            return p.startDate === planned?.startDate && p.endDate === planned.endDate;
          });
        if (!same) throw new AccountingFiscalYearInvalid({ reason: 'code_taken' });
        return year;
      }
      const first = years[0];
      const last = years.at(-1);
      if (
        first &&
        last &&
        input.startDate !== addDays(last.endDate, 1) &&
        endDate !== addDays(first.startDate, -1)
      ) {
        throw new AccountingFiscalYearInvalid({ reason: 'not_contiguous' });
      }
      const id = uuidv7();
      await ctx.tx.insert(fiscalYear).values({
        id,
        organizationId: ctx.organizationId,
        code: input.code,
        startDate: input.startDate,
        endDate,
      });
      await ctx.tx.insert(fiscalPeriod).values(
        periods.map((p, i) => ({
          id: uuidv7(),
          organizationId: ctx.organizationId,
          fiscalYearId: id,
          number: i + 1,
          startDate: p.startDate,
          endDate: p.endDate,
        })),
      );
      await ctx.audit({
        action: 'accounting.fiscalYear.created',
        entity: { type: 'accounting.fiscalYear', id },
        data: { code: input.code, startDate: input.startDate, endDate },
      });
      return loadYear(ctx, id);
    },
  }),

  listFiscalYears: defineService({
    input: z.object({}),
    output: z.array(FiscalYearOutput),
    permission: 'accounting.read',
    kind: 'query',
    async handler(_input, ctx) {
      const years = await ctx.tx
        .select({ id: fiscalYear.id })
        .from(fiscalYear)
        .where(eq(fiscalYear.organizationId, ctx.organizationId))
        .orderBy(asc(fiscalYear.startDate));
      const out = [];
      for (const y of years) out.push(await loadYear(ctx, y.id));
      return out;
    },
  }),

  listPeriods: defineService({
    input: z.object({ from: IsoDate.optional(), to: IsoDate.optional() }),
    output: z.array(PeriodOutput),
    permission: 'accounting.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select({ p: fiscalPeriod, code: fiscalYear.code })
        .from(fiscalPeriod)
        .innerJoin(fiscalYear, eq(fiscalYear.id, fiscalPeriod.fiscalYearId))
        .where(
          and(
            eq(fiscalPeriod.organizationId, ctx.organizationId),
            input.from ? gte(fiscalPeriod.endDate, input.from) : undefined,
            input.to ? lte(fiscalPeriod.startDate, input.to) : undefined,
          ),
        )
        .orderBy(asc(fiscalPeriod.startDate));
      return rows.map((r) => ({ ...periodFields(r.p), fiscalYearCode: r.code }));
    },
  }),

  closePeriod: defineService({
    input: z.object({
      periodId: z.uuid(),
      to: z.enum(['softClosed', 'hardClosed']),
      reason: z.string().max(500).optional(),
    }),
    output: PeriodOutput,
    permission: 'accounting.period.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await lockCalendar(ctx);
      const period = await lockPeriod(ctx, input.periodId);
      if (RANK[period.status] >= RANK[input.to]) {
        throw new AccountingInvalidState({
          documentId: period.id,
          status: period.status,
          action: 'close',
        });
      }
      const [earlierOpen] = await ctx.tx
        .select({ id: fiscalPeriod.id })
        .from(fiscalPeriod)
        .where(
          and(
            eq(fiscalPeriod.organizationId, ctx.organizationId),
            lt(fiscalPeriod.startDate, period.startDate),
            eq(fiscalPeriod.status, 'open'),
          ),
        )
        .orderBy(desc(fiscalPeriod.startDate))
        .limit(1);
      if (earlierOpen) {
        throw new AccountingPeriodOrder({ periodId: period.id, blockingPeriodId: earlierOpen.id });
      }
      await changeState(ctx, period, input.to, input.reason);
      const fy = await fiscalYearOf(ctx, period.fiscalYearId);
      return { ...periodFields(period), state: input.to, fiscalYearCode: fy.code };
    },
  }),

  reopenPeriod: defineService({
    input: z.object({
      periodId: z.uuid(),
      to: z.enum(['open', 'softClosed']).default('open'),
      reason: z.string().max(500).optional(),
    }),
    output: PeriodOutput,
    permission: 'accounting.period.manage',
    kind: 'mutation',
    async handler(input, ctx) {
      await lockCalendar(ctx);
      const period = await lockPeriod(ctx, input.periodId);
      if (RANK[period.status] <= RANK[input.to]) {
        throw new AccountingInvalidState({
          documentId: period.id,
          status: period.status,
          action: 'reopen',
        });
      }
      const fy = await fiscalYearOf(ctx, period.fiscalYearId);
      if (fy.status === 'closed') {
        throw new AccountingInvalidState({
          documentId: period.id,
          status: 'fiscalYearEndClosed',
          action: 'reopen',
        });
      }
      if (period.status === 'hardClosed' && !(await ctx.can('accounting.period.reopenHard'))) {
        throw new Forbidden({ permission: 'accounting.period.reopenHard', service: ctx.service });
      }
      await changeState(ctx, period, input.to, input.reason);
      return { ...periodFields(period), state: input.to, fiscalYearCode: fy.code };
    },
  }),
};
