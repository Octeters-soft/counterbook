// SPDX-License-Identifier: MIT
import type { ServiceContext } from '@counterbook/core';
import type { PostingGuard, Proposal } from '@counterbook/ledger';
import { and, eq, sql } from 'drizzle-orm';
import { accountsByIds } from './accounts.js';
import { txCache } from './cache.js';
import type { PostedEntryRow } from './cache.js';
import { findPeriod, functionalAsset, requireSettings } from './calendar.js';
import { addDays, todayIn } from './dates.js';
import { assertDimensions } from './dimensions.js';
import {
  AccountingAccountInactive,
  AccountingAccountIsGroup,
  AccountingAccountNotFound,
  AccountingBackdateLimit,
  AccountingFutureDate,
  AccountingGlWriteOutsideAccounting,
  AccountingPartyNotAllowed,
  AccountingPartyRequired,
  AccountingPeriodNotFound,
  CurrencyNotSupported,
  parseAddress,
  PeriodClosed,
} from './model.js';
import { postedEntry } from './schema.js';

export async function entryForReference(
  ctx: ServiceContext,
  reference: string,
): Promise<PostedEntryRow | undefined> {
  const cache = txCache(ctx).entries;
  const cached = cache.get(reference);
  if (cached) return cached;
  const [row] = await ctx.tx
    .select()
    .from(postedEntry)
    .where(
      and(
        eq(postedEntry.organizationId, ctx.organizationId),
        eq(postedEntry.reference, reference),
        sql`${postedEntry.dbTransactionId} = pg_current_xact_id()`,
      ),
    );
  if (row) cache.set(reference, row);
  return row;
}

function entriesOf(p: Proposal) {
  return [...p.posted, ...p.pending];
}

async function checkPeriod(ctx: ServiceContext, p: Proposal): Promise<void> {
  const s = await requireSettings(ctx);
  const date = p.effectiveDate;
  const period = await findPeriod(ctx, date, 'share');
  if (!period) throw new AccountingPeriodNotFound({ date });
  if (period.status === 'hardClosed') {
    throw new PeriodClosed({ date, periodId: period.id, state: period.status });
  }
  if (period.status === 'softClosed') {
    const entry = await entryForReference(ctx, p.reference);
    const allowed =
      entry?.kind === 'closing' ||
      (entry?.kind === 'adjustment' && (await ctx.can('accounting.period.adjust')));
    if (!allowed) throw new PeriodClosed({ date, periodId: period.id, state: period.status });
  }
  const today = todayIn(s.timezone);
  if (s.maxFutureDays !== null) {
    const latest = addDays(today, s.maxFutureDays);
    if (date > latest) throw new AccountingFutureDate({ date, latest });
  }
  if (s.backdateLimitDays !== null) {
    const earliest = addDays(today, -s.backdateLimitDays);
    // A year-end close always posts on the year's last day, which is usually long past.
    const closing = (await entryForReference(ctx, p.reference))?.kind === 'closing';
    if (date < earliest && !closing && !(await ctx.can('accounting.backdate'))) {
      throw new AccountingBackdateLimit({ date, earliest });
    }
  }
}

async function checkAccounts(ctx: ServiceContext, p: Proposal): Promise<void> {
  // Reversals and year-end closing entries replay balances that were valid when posted: an
  // account or dimension value deactivated since, or a dimension rule added since, must not
  // block them.
  const replay =
    p.kind === 'reverse' || (await entryForReference(ctx, p.reference))?.kind === 'closing';
  const entries = entriesOf(p).map((e) => {
    const parsed = parseAddress(e.account);
    if (!parsed) throw new AccountingAccountNotFound({ account: e.account });
    return { ...parsed, dimensions: e.dimensions };
  });
  const rows = await accountsByIds(ctx, [...new Set(entries.map((e) => e.accountId))]);
  for (const e of entries) {
    const row = rows.get(e.accountId);
    if (!row) throw new AccountingAccountNotFound({ account: e.accountId });
    if (row.isGroup) throw new AccountingAccountIsGroup({ accountId: row.id });
    if (row.status !== 'active' && !replay) {
      throw new AccountingAccountInactive({ accountId: row.id });
    }
    if (row.partyRole && !e.partyId) throw new AccountingPartyRequired({ accountId: row.id });
    if (!row.partyRole && e.partyId) throw new AccountingPartyNotAllowed({ accountId: row.id });
  }
  if (!replay) await assertDimensions(ctx, entries);
}

export function accountingGuards(options: { glWriters: 'accounting' | 'any' }): PostingGuard[] {
  return [
    {
      id: 'accounting.writer',
      books: ['gl'],
      async check(ctx, p) {
        if (options.glWriters === 'any') return;
        if (!(await entryForReference(ctx, p.reference))) {
          throw new AccountingGlWriteOutsideAccounting({ reference: p.reference });
        }
      },
    },
    { id: 'accounting.period', books: ['gl'], check: checkPeriod },
    {
      id: 'accounting.currency',
      books: ['gl'],
      async check(ctx, p) {
        const s = await requireSettings(ctx);
        const asset = functionalAsset(s);
        for (const e of entriesOf(p)) {
          if (e.asset !== asset) {
            throw new CurrencyNotSupported({ currency: e.asset, functional: asset });
          }
        }
      },
    },
    { id: 'accounting.accounts', books: ['gl'], check: checkAccounts },
  ];
}
