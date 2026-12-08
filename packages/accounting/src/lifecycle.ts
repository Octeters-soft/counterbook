// SPDX-License-Identifier: MIT
import { Forbidden, ValidationFailed } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { fiscalYearOf, findPeriod, requirePeriod } from './calendar.js';
import {
  AccountingInvalidState,
  documentCancelled,
  documentHeld,
  documentPosted,
  documentReversed,
  documentSubmitted,
  PeriodClosed,
  submissionChecksPoint,
} from './model.js';
import type { PostingResult, SubmissionSubject } from './model.js';
import { reverseEntry } from './posting.js';
import type { DOCUMENT_STATUSES } from './schema.js';

export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface DocumentRow {
  readonly id: string;
  readonly kind: string;
  readonly number: string | null;
  readonly status: DocumentStatus;
  readonly postingDate: string;
  readonly description: string | null;
  readonly holdReason: string | null;
  readonly reversalDate: string | null;
}

export interface StatusPatch {
  status?: DocumentStatus;
  number?: string;
  holdReason?: string | null;
  reversalDate?: string;
  submittedAt?: Date;
  postedAt?: Date;
}

export interface Lifecycle<R extends DocumentRow = DocumentRow> {
  readonly documentType: string;
  readonly row: R;
  patch(values: StatusPatch): Promise<R>;
  prepareSubmit(row: R): Promise<void>;
  subject(row: R): Promise<SubmissionSubject>;
  beforePost?(row: R): Promise<void>;
  /** Leave the document submitted without posting. Post-dated cheques use this. */
  deferPost?(row: R): Promise<boolean>;
  post(row: R): Promise<PostingResult>;
  beforeReverse?(row: R, date: string): Promise<void>;
  output(row: R): Promise<unknown>;
}

export function postReference(row: DocumentRow): string {
  return `accounting:${row.kind}:${row.id}:post`;
}

export async function requireWrite(ctx: ServiceContext, permission: string): Promise<void> {
  if (ctx.internal) return;
  if (!(await ctx.can(permission))) throw new Forbidden({ permission, service: ctx.service });
}

async function eventPayload<R extends DocumentRow>(lc: Lifecycle<R>, row: R) {
  const s = await lc.subject(row);
  return {
    documentType: s.documentType,
    documentId: s.documentId,
    number: row.number,
    ...(s.partyId ? { partyId: s.partyId } : {}),
    amount: s.amount.toString(),
  };
}

export async function postDocument<R extends DocumentRow>(
  ctx: ServiceContext,
  lc: Lifecycle<R>,
  row: R,
): Promise<R> {
  await lc.beforePost?.(row);
  const posted = await lc.post(row);
  const updated = await lc.patch({ status: 'posted', holdReason: null, postedAt: new Date() });
  await ctx.audit({
    action: 'accounting.document.posted',
    entity: { type: lc.documentType, id: row.id },
    data: { postedEntryId: posted.postedEntryId, transactionId: posted.transactionId },
  });
  await ctx.emit(documentPosted, {
    ...(await eventPayload(lc, updated)),
    postedEntryId: posted.postedEntryId,
    transactionId: posted.transactionId,
  });
  return updated;
}

export async function submit<R extends DocumentRow>(
  ctx: ServiceContext,
  lc: Lifecycle<R>,
): Promise<unknown> {
  const row = lc.row;
  if (row.status === 'posted' || row.status === 'submitted') return lc.output(row);
  if (row.status !== 'draft') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'submit' });
  }
  await lc.prepareSubmit(row);
  const period = await requirePeriod(ctx, row.postingDate);
  const fy = await fiscalYearOf(ctx, period.fiscalYearId);
  const number =
    row.number ??
    (await ctx.numbering.next(`accounting.${row.kind}`, {
      date: row.postingDate,
      tokens: { FY: fy.code },
    }));
  const submitted = await lc.patch({ status: 'submitted', number, submittedAt: new Date() });
  await ctx.audit({
    action: 'accounting.document.submitted',
    entity: { type: lc.documentType, id: row.id },
    data: { number },
  });
  await ctx.emit(documentSubmitted, await eventPayload(lc, submitted));
  const subject = await lc.subject(submitted);
  const holds: { id: string; reason?: string | undefined }[] = [];
  for (const check of ctx.extensions(submissionChecksPoint)) {
    if (check.documentTypes && !check.documentTypes.includes(lc.documentType)) continue;
    const decision = await check.check(ctx, subject);
    if (decision.decision === 'hold') {
      holds.push({ id: check.id, ...(decision.reason ? { reason: decision.reason } : {}) });
    }
  }
  if (holds.length) {
    const first = holds[0];
    const held = await lc.patch({ holdReason: first?.reason ?? first?.id ?? null });
    for (const hold of holds) {
      await ctx.audit({
        action: 'accounting.document.held',
        entity: { type: lc.documentType, id: row.id },
        data: { check: hold.id, reason: hold.reason ?? null },
      });
      await ctx.emit(documentHeld, {
        ...(await eventPayload(lc, submitted)),
        checkId: hold.id,
        ...(hold.reason ? { reason: hold.reason } : {}),
      });
    }
    return lc.output(held);
  }
  if (await lc.deferPost?.(submitted)) return lc.output(submitted);
  return lc.output(await postDocument(ctx, lc, submitted));
}

export async function resume<R extends DocumentRow>(
  ctx: ServiceContext,
  lc: Lifecycle<R>,
  outcome: 'approved' | 'rejected',
  reason: string | undefined,
): Promise<unknown> {
  const row = lc.row;
  if (row.status !== 'submitted') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'resume' });
  }
  await ctx.audit({
    action: `accounting.document.${outcome}`,
    entity: { type: lc.documentType, id: row.id },
    data: { reason: reason ?? null },
  });
  if (outcome === 'approved') {
    await lc.prepareSubmit(row);
    if (await lc.deferPost?.(row)) return lc.output(row);
    return lc.output(await postDocument(ctx, lc, row));
  }
  return lc.output(await lc.patch({ status: 'draft', holdReason: reason ?? null }));
}

export async function cancel<R extends DocumentRow>(
  ctx: ServiceContext,
  lc: Lifecycle<R>,
  reason: string | undefined,
): Promise<unknown> {
  const row = lc.row;
  if (row.status === 'cancelled') return lc.output(row);
  if (row.status !== 'draft' && row.status !== 'submitted') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'cancel' });
  }
  const cancelled = await lc.patch({ status: 'cancelled' });
  await ctx.audit({
    action: 'accounting.document.cancelled',
    entity: { type: lc.documentType, id: row.id },
    data: { reason: reason ?? null },
  });
  await ctx.emit(documentCancelled, await eventPayload(lc, row));
  return lc.output(cancelled);
}

export async function reversalDate(
  ctx: ServiceContext,
  postingDate: string,
  given: string | undefined,
): Promise<string> {
  let date = given;
  if (date === undefined) {
    const period = await findPeriod(ctx, postingDate);
    if (period && period.status !== 'open') {
      throw new PeriodClosed({ date: postingDate, periodId: period.id, state: period.status });
    }
    date = postingDate;
  }
  if (date < postingDate) {
    throw new ValidationFailed({
      issues: [{ path: ['date'], message: 'Before the original posting date', code: 'too_small' }],
    });
  }
  return date;
}

export async function reverse<R extends DocumentRow>(
  ctx: ServiceContext,
  lc: Lifecycle<R>,
  given: string | undefined,
): Promise<unknown> {
  const row = lc.row;
  if (row.status === 'reversed') return lc.output(row);
  if (row.status !== 'posted') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'reverse' });
  }
  const date = await reversalDate(ctx, row.postingDate, given);
  await lc.beforeReverse?.(row, date);
  const result = await reverseEntry(ctx, {
    originalReference: postReference(row),
    date,
    description: row.description,
    meta: {
      reference: `accounting:${row.kind}:${row.id}:reverse`,
      kind: row.kind,
      documentType: lc.documentType,
      documentId: row.id,
      number: row.number,
    },
  });
  const reversed = await lc.patch({ status: 'reversed', reversalDate: date });
  await ctx.audit({
    action: 'accounting.document.reversed',
    entity: { type: lc.documentType, id: row.id },
    data: { date, postedEntryId: result.postedEntryId },
  });
  await ctx.emit(documentReversed, {
    ...(await eventPayload(lc, row)),
    postedEntryId: result.postedEntryId,
    transactionId: result.transactionId,
  });
  return lc.output(reversed);
}
