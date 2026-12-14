// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contribute,
  defineEvent,
  definePlugin,
  defineService,
  extensionPoint,
} from '@counterbook/core';
import type { CallContext, ServiceContext } from '@counterbook/core';
import type { ApprovableDocuments, SubmissionCheck } from '@counterbook/accounting';
import { createTestCore, systemActor, testOrganizationId } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { approvalPredicatesPoint, platform, scopeTypesPoint } from '../src/index.js';
import type { Stage } from '../src/index.js';
import { headerIdentity } from '../src/dev.js';

// The approvals engine, on a small document family that holds like the real ones.

const MEMO = 'memo.memo';
const memoChecks = extensionPoint<SubmissionCheck>('memo.submissionChecks', {
  cardinality: 'many',
});
const memoReleased = defineEvent({
  type: 'memo.memo.released',
  version: 1,
  schema: z.object({ id: z.string(), outcome: z.string() }),
});

type MemoRow = {
  status: string;
  reason: string | null;
};

/** Raw SQL rows; drizzle types `execute` loosely. */
async function rows<T>(ctx: ServiceContext, query: SQL): Promise<T[]> {
  const r = (await ctx.tx.execute(query)) as unknown as { rows: T[] };
  return r.rows;
}

async function memoRow(ctx: ServiceContext, id: string, lock = false): Promise<MemoRow> {
  const [row] = await rows<MemoRow>(
    ctx,
    sql`SELECT status, reason FROM memo.doc WHERE id = ${id}::uuid AND organization_id = ${ctx.organizationId} ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  if (!row) throw new Error(`no memo ${id}`);
  return row;
}

const memo = definePlugin({
  id: 'memo',
  version: '0.0.0',
  services: {
    create: defineService({
      input: z.object({
        amount: z.int(),
        currency: z.string().default('USD'),
        functionalAmount: z.int().optional(),
        dimensions: z.record(z.string(), z.string()).default({}),
      }),
      output: z.string(),
      permission: 'memo.write',
      kind: 'mutation',
      async handler(input, ctx) {
        const id = crypto.randomUUID();
        const user = ctx.actor.type === 'user' ? ctx.actor.userId : null;
        await ctx.tx.execute(
          sql`INSERT INTO memo.doc (id, organization_id, status, amount, currency, functional_amount, dimensions, created_by)
              VALUES (${id}::uuid, ${ctx.organizationId}, 'draft', ${input.amount}, ${input.currency},
                      ${input.functionalAmount ?? null}, ${JSON.stringify(input.dimensions)}::jsonb, ${user})`,
        );
        return id;
      },
    }),
    submit: defineService({
      input: z.object({ id: z.uuid() }),
      output: z.object({ status: z.string(), reason: z.string().nullable() }),
      permission: 'memo.write',
      kind: 'mutation',
      async handler(input, ctx) {
        const [row] = await rows<{
          amount: string;
          currency: string;
          functional_amount: string | null;
          dimensions: Record<string, string>;
          created_by: string | null;
          status: string;
        }>(ctx, sql`SELECT * FROM memo.doc WHERE id = ${input.id}::uuid FOR UPDATE`);
        if (!row || row.status !== 'draft') throw new Error('not a draft');
        let held: string | null = null;
        for (const check of ctx.extensions(memoChecks)) {
          const decision = await check.check(ctx, {
            documentType: MEMO,
            documentId: input.id,
            number: null,
            amount: BigInt(row.amount),
            currency: row.currency,
            ...(row.functional_amount === null
              ? {}
              : { functionalAmount: BigInt(row.functional_amount) }),
            dimensions: row.dimensions,
            postingDate: '2026-12-08',
            createdBy: row.created_by ? { type: 'user', userId: row.created_by } : null,
          });
          if (decision.decision === 'hold') held ??= decision.reason ?? check.id;
        }
        const status = held ? 'submitted' : 'posted';
        await ctx.tx.execute(
          sql`UPDATE memo.doc SET status = ${status}, reason = ${held} WHERE id = ${input.id}::uuid`,
        );
        return { status, reason: held };
      },
    }),
    resume: defineService({
      input: z.object({
        id: z.uuid(),
        decision: z.enum(['approved', 'rejected']),
        reason: z.string().optional(),
      }),
      output: z.object({ status: z.string() }),
      permission: 'memo.resume',
      kind: 'mutation',
      async handler(input, ctx) {
        const row = await memoRow(ctx, input.id, true);
        if (row.status !== 'submitted') throw new Error(`cannot resume a ${row.status} memo`);
        const status = input.decision === 'approved' ? 'posted' : 'draft';
        await ctx.tx.execute(
          sql`UPDATE memo.doc SET status = ${status}, reason = ${input.reason ?? null} WHERE id = ${input.id}::uuid`,
        );
        // Emitting proves the resume runs in memo's own context, not platform's.
        await ctx.emit(memoReleased, { id: input.id, outcome: input.decision });
        return { status };
      },
    }),
    cancel: defineService({
      input: z.object({ id: z.uuid() }),
      output: z.null(),
      permission: 'memo.write',
      kind: 'mutation',
      async handler(input, ctx) {
        await ctx.tx.execute(
          sql`UPDATE memo.doc SET status = 'cancelled' WHERE id = ${input.id}::uuid`,
        );
        return null;
      },
    }),
    get: defineService({
      input: z.object({ id: z.uuid() }),
      output: z.object({ status: z.string(), reason: z.string().nullable() }),
      permission: 'memo.write',
      kind: 'query',
      handler: (input, ctx) => memoRow(ctx, input.id),
    }),
  },
  events: { memoReleased },
  extensions: { submissionChecks: memoChecks },
  permissions: [{ id: 'memo.write' }, { id: 'memo.resume' }],
  contributes: [
    contribute(approvalPredicatesPoint, {
      id: 'memo.flagged',
      params: z.object({ flag: z.string() }),
      evaluate: (_ctx, subject, params) =>
        Promise.resolve(subject.dimensions.flag === (params as { flag: string }).flag),
    }),
  ],
});

const documentOf = (input: unknown) => {
  const id = (input as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? { documentType: MEMO, documentId: id } : null;
};
const memoRef = { kind: 'pluginRef', id: 'memo' } as const;
const memoApprovables: ApprovableDocuments = {
  plugin: 'memo',
  documentTypes: [MEMO],
  checks: memoChecks,
  resumeServices: [{ service: 'memo.resume', documentOf }],
  cancelServices: [{ service: 'memo.cancel', documentOf }],
  async resume(ctx, input) {
    const api = ctx.plugin(memoRef as never) as unknown as {
      resume(i: unknown): Promise<unknown>;
    };
    await api.resume({ id: input.documentId, decision: input.outcome, reason: input.reason });
  },
};

const identity = headerIdentity();
const plugins = [
  platform({ identity, approvals: { documents: [memoApprovables] } }),
  memo,
  definePlugin({
    id: 'memo-scopes',
    version: '0.0.0',
    contributes: [contribute(scopeTypesPoint, { type: 'branch', parents: [] })],
  }),
] as const;
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
  await t.pool.query(`
    CREATE SCHEMA memo;
    CREATE TABLE memo.doc (
      id uuid PRIMARY KEY, organization_id text NOT NULL, status text NOT NULL,
      amount bigint NOT NULL, currency text NOT NULL, functional_amount bigint,
      dimensions jsonb NOT NULL, created_by text, reason text);
    CREATE SCHEMA IF NOT EXISTS cb_accounting;
    CREATE TABLE IF NOT EXISTS cb_accounting.settings (
      organization_id text PRIMARY KEY, functional_currency text NOT NULL,
      currency_precision integer NOT NULL);
  `);
});
afterAll(async () => {
  await t.close();
});

/** An organization: owner, a clerk who writes memos, two managers, a CFO and a spare member. */
async function newOrg(options: { currency?: string } = {}) {
  const organizationId = testOrganizationId();
  const as = (userId: string): CallContext => ({
    actor: { type: 'user', userId },
    organizationId,
  });
  const api = t.core.api;
  await api.platform.createOrganization(
    { ownerUserId: 'owner' },
    { actor: systemActor('bootstrap'), organizationId },
  );
  const owner = as('owner');
  for (const userId of ['bob', 'mia', 'max', 'cfo', 'dee']) {
    await api.platform.addMember({ userId }, owner);
  }
  const clerk = await api.platform.createRole(
    { key: 'clerk', name: 'Clerk', permissions: ['memo.write'] },
    owner,
  );
  const manager = await api.platform.createRole(
    { key: 'manager', name: 'Manager', permissions: ['memo.write'] },
    owner,
  );
  const cfo = await api.platform.createRole(
    { key: 'cfo', name: 'CFO', permissions: ['memo.write'] },
    owner,
  );
  await api.platform.grant({ userId: 'bob', roleId: clerk.id }, owner);
  await api.platform.grant({ userId: 'mia', roleId: manager.id }, owner);
  await api.platform.grant({ userId: 'max', roleId: manager.id }, owner);
  await api.platform.grant({ userId: 'cfo', roleId: cfo.id }, owner);
  await api.platform.grant({ userId: 'dee', roleId: clerk.id }, owner);
  if (options.currency) {
    await t.pool.query(
      'INSERT INTO cb_accounting.settings (organization_id, functional_currency, currency_precision) VALUES ($1, $2, 2)',
      [organizationId, options.currency],
    );
  }
  const rule = (stages: Stage[] | unknown[], extra: Record<string, unknown> = {}) =>
    api.platform.createApprovalRule(
      { documentType: MEMO, name: 'Memo rule', priority: 10, stages: stages as Stage[], ...extra },
      owner,
    );
  const submit = async (by: string, fields: Record<string, unknown> = { amount: 1000 }) => {
    const id = await api.memo.create(fields as { amount: number }, as(by));
    return { id, result: await api.memo.submit({ id }, as(by)) };
  };
  const tasks = async (userId: string) => api.platform.listMyApprovalTasks({}, as(userId));
  const only = async (userId: string) => {
    const mine = await tasks(userId);
    expect(mine, `open tasks of ${userId}`).toHaveLength(1);
    return mine[0]!;
  };
  return { organizationId, as, owner, api, rule, submit, tasks, only };
}

const managersAll = { approvers: [{ role: 'manager' }], mode: 'allOf' };
const cfoAny = { approvers: [{ role: 'cfo' }], mode: 'anyOf' };

describe('approvals engine', () => {
  it('lets a document through when no rule matches, and records nothing', async () => {
    const o = await newOrg();
    const { id, result } = await o.submit('bob');
    expect(result).toEqual({ status: 'posted', reason: null });
    await expect(
      o.api.platform.getApprovalRequest({ documentType: MEMO, documentId: id }, o.owner),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND' });
  });

  it('runs stages in order, all-of then any-of, and releases the document at the end', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [managersAll] }, { steps: [cfoAny], finalSignOff: true }]);
    const { id, result } = await o.submit('bob');
    expect(result.status).toBe('submitted');
    expect(result.reason).toMatch(/^approval:/);

    const miaTask = await o.only('mia');
    await expect(
      o.api.platform.decideApproval({ taskId: miaTask.id, decision: 'approve' }, o.as('max')),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ASSIGNEE' });
    // The family's own release is closed while the request is open, even for the owner.
    await expect(o.api.memo.resume({ id, decision: 'approved' }, o.owner)).rejects.toMatchObject({
      code: 'APPROVAL_PENDING',
    });

    await o.api.platform.decideApproval({ taskId: miaTask.id, decision: 'approve' }, o.as('mia'));
    expect(await o.tasks('cfo')).toHaveLength(0);
    const maxTask = await o.only('max');
    await o.api.platform.decideApproval({ taskId: maxTask.id, decision: 'approve' }, o.as('max'));
    const cfoTask = await o.only('cfo');
    expect(cfoTask.stage).toBe(1);
    const done = await o.api.platform.decideApproval(
      { taskId: cfoTask.id, decision: 'approve', comment: 'fine' },
      o.as('cfo'),
    );
    expect(done.status).toBe('approved');
    expect(await o.api.memo.get({ id }, o.owner)).toMatchObject({ status: 'posted' });

    const detail = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: id },
      o.as('bob'),
    );
    expect(detail.history.map((a) => a.kind)).toEqual([
      'submit',
      'stageActivated',
      'taskAssigned',
      'taskAssigned',
      'approve',
      'approve',
      'stageActivated',
      'taskAssigned',
      'approve',
      'approved',
    ]);
    // A decided task cannot be decided again.
    await expect(
      o.api.platform.decideApproval({ taskId: cfoTask.id, decision: 'reject' }, o.as('cfo')),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUEST_CLOSED' });
    // Once decided, the history cannot be rewritten.
    await expect(
      t.pool.query(`UPDATE cb_platform.approval_history SET kind = 'x' WHERE request_id = $1`, [
        detail.id,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it('keeps the requester and the creator out of their own approval', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [{ approvers: [{ role: 'manager' }], mode: 'anyOf' }] }]);
    await o.submit('mia');
    expect(await o.tasks('mia')).toHaveLength(0);
    expect(await o.tasks('max')).toHaveLength(1);

    // Only one approver, and that is the requester: the submission fails and nothing is held.
    const p = await newOrg();
    await p.rule([{ steps: [cfoAny] }]);
    const id = await p.api.memo.create({ amount: 1 }, p.as('cfo'));
    await expect(p.api.memo.submit({ id }, p.as('cfo'))).rejects.toMatchObject({
      code: 'APPROVAL_NO_APPROVER',
    });
    expect(await p.api.memo.get({ id }, p.owner)).toMatchObject({ status: 'draft' });

    // Unless the rule allows it.
    const q = await newOrg();
    await q.rule([{ steps: [cfoAny] }], { allowSelfApproval: true });
    await q.submit('cfo');
    expect(await q.tasks('cfo')).toHaveLength(1);
  });

  it('returns a rejected document to draft, and a new submission opens a new request', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [cfoAny] }]);
    const { id } = await o.submit('bob');
    const task = await o.only('cfo');
    const rejected = await o.api.platform.decideApproval(
      { taskId: task.id, decision: 'reject', comment: 'too vague' },
      o.as('cfo'),
    );
    expect(rejected.status).toBe('rejected');
    expect(await o.api.memo.get({ id }, o.owner)).toEqual({ status: 'draft', reason: 'too vague' });
    await o.api.memo.submit({ id }, o.as('bob'));
    const again = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: id },
      o.as('bob'),
    );
    expect(again.id).not.toBe(rejected.id);
    expect(again.status).toBe('open');
  });

  it('rolls the decision back when the release fails', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [cfoAny] }]);
    const { id } = await o.submit('bob');
    const task = await o.only('cfo');
    // The family refuses the release (as accounting does for a closed period).
    await t.pool.query(`UPDATE memo.doc SET status = 'locked' WHERE id = $1`, [id]);
    await expect(
      o.api.platform.decideApproval({ taskId: task.id, decision: 'approve' }, o.as('cfo')),
    ).rejects.toThrow(/cannot resume a locked memo/);
    const request = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: id },
      o.as('bob'),
    );
    expect(request.status).toBe('open');
    expect((await o.only('cfo')).id).toBe(task.id);
  });

  it('cancels the request when the document is cancelled, and the requester may cancel it', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [cfoAny] }]);
    const first = await o.submit('bob');
    await o.api.memo.cancel({ id: first.id }, o.as('bob'));
    const cancelled = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: first.id },
      o.as('bob'),
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.tasks.map((x) => x.status)).toEqual(['cancelled']);

    const second = await o.submit('bob');
    const open = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: second.id },
      o.as('bob'),
    );
    await expect(
      o.api.platform.cancelApprovalRequest({ requestId: open.id }, o.as('dee')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await o.api.platform.cancelApprovalRequest({ requestId: open.id, reason: 'oops' }, o.as('bob'));
    expect(await o.api.memo.get({ id: second.id }, o.owner)).toEqual({
      status: 'draft',
      reason: 'oops',
    });
  });

  it('compares amounts in the functional currency and fails closed when it cannot', async () => {
    const o = await newOrg({ currency: 'USD' });
    await o.rule([{ steps: [cfoAny] }], { condition: { amountGte: '100.00' } });
    expect((await o.submit('bob', { amount: 9_999 })).result.status).toBe('posted');
    expect((await o.submit('bob', { amount: 10_000 })).result.status).toBe('submitted');
    // A foreign amount with its functional value is compared by that value.
    expect(
      (await o.submit('bob', { amount: 50_000, currency: 'EUR', functionalAmount: 5_000 })).result
        .status,
    ).toBe('posted');
    // Without one, the stricter path applies.
    expect((await o.submit('bob', { amount: 1, currency: 'EUR' })).result.status).toBe('submitted');
    // An organization without accounting settings has no functional currency at all.
    const p = await newOrg();
    await p.rule([{ steps: [cfoAny] }], { condition: { amountGte: '100.00' } });
    expect((await p.submit('bob', { amount: 1 })).result.status).toBe('submitted');
  });

  it('skips a stage whose condition is false, and uses contributed predicates', async () => {
    const o = await newOrg({ currency: 'USD' });
    await o.rule(
      [
        { steps: [{ approvers: [{ role: 'manager' }], mode: 'anyOf' }] },
        { steps: [cfoAny], when: { amountGte: '1000.00' } },
      ],
      { condition: { predicate: 'memo.flagged', params: { flag: 'review' } } },
    );
    expect((await o.submit('bob', { amount: 50_000 })).result.status).toBe('posted');
    await o.submit('bob', { amount: 50_000, dimensions: { flag: 'review' } });
    const task = await o.only('mia');
    const done = await o.api.platform.decideApproval(
      { taskId: task.id, decision: 'approve' },
      o.as('mia'),
    );
    expect(done).toMatchObject({ status: 'approved', activeStages: [0] });
    expect(await o.tasks('max')).toHaveLength(0);

    await expect(
      o.rule([{ steps: [cfoAny] }], { priority: 20, condition: { predicate: 'nope' } }),
    ).rejects.toMatchObject({ code: 'APPROVAL_RULE_INVALID' });
    await expect(
      o.rule([{ steps: [{ approvers: [{ role: 'ghost' }] }] }], { priority: 21 }),
    ).rejects.toMatchObject({ code: 'APPROVAL_RULE_INVALID' });
    await expect(o.rule([{ steps: [cfoAny] }])).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('holds a document whose project dimension is a scope in the rule, and no other', async () => {
    const o = await newOrg();
    const p = await o.api.platform.createScope(
      { type: 'branch', code: 'P', name: 'Project P' },
      o.owner,
    );
    const q = await o.api.platform.createScope(
      { type: 'branch', code: 'Q', name: 'Project Q' },
      o.owner,
    );
    await o.rule([{ steps: [managersAll] }], { condition: { scopeIn: [p.id] } });
    expect(
      (await o.submit('bob', { amount: 10, dimensions: { project: q.id } })).result.status,
    ).toBe('posted');
    expect((await o.submit('bob', { amount: 10, dimensions: {} })).result.status).toBe('posted');
    const held = await o.submit('bob', { amount: 10, dimensions: { project: p.id } });
    expect(held.result.status).toBe('submitted');
    expect(await o.tasks('mia')).toHaveLength(1);
  });

  it('counts concurrent all-of decisions once and activates the next stage once', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [managersAll] }, { steps: [cfoAny] }]);
    await o.submit('bob');
    const [mia, max] = [await o.only('mia'), await o.only('max')];
    await Promise.all([
      o.api.platform.decideApproval({ taskId: mia.id, decision: 'approve' }, o.as('mia')),
      o.api.platform.decideApproval({ taskId: max.id, decision: 'approve' }, o.as('max')),
    ]);
    expect(await o.tasks('cfo')).toHaveLength(1);
  });

  it('keeps earlier approvers out of the final sign-off and falls back to the owner', async () => {
    const o = await newOrg();
    await o.rule([
      { steps: [managersAll] },
      { steps: [{ approvers: [{ role: 'manager' }] }], finalSignOff: true },
    ]);
    const { id } = await o.submit('bob');
    for (const user of ['mia', 'max']) {
      const task = await o.only(user);
      await o.api.platform.decideApproval({ taskId: task.id, decision: 'approve' }, o.as(user));
    }
    expect(await o.tasks('mia')).toHaveLength(0);
    const ownerTask = await o.only('owner');
    expect(ownerTask.stage).toBe(1);
    await o.api.platform.decideApproval({ taskId: ownerTask.id, decision: 'approve' }, o.owner);
    const detail = await o.api.platform.getApprovalRequest(
      { documentType: MEMO, documentId: id },
      o.owner,
    );
    expect(detail.history.map((a) => a.kind)).toContain('fallbackToOwner');
    expect(detail.status).toBe('approved');
  });

  it('follows a delegation, but never to the requester', async () => {
    const o = await newOrg();
    await o.rule([{ steps: [cfoAny] }]);
    const now = Date.now();
    const range = { startsAt: new Date(now - 60_000), endsAt: new Date(now + 3_600_000) };
    await o.api.platform.createApprovalDelegation({ toUserId: 'dee', ...range }, o.as('cfo'));
    await o.submit('bob');
    const task = await o.only('dee');
    expect(task.delegatedFrom).toBe('cfo');
    await o.api.platform.decideApproval({ taskId: task.id, decision: 'approve' }, o.as('dee'));

    // dee submits: the delegation would hand dee their own approval, so cfo keeps it.
    await o.submit('dee');
    expect(await o.tasks('dee')).toHaveLength(0);
    expect(await o.tasks('cfo')).toHaveLength(1);
    await expect(
      o.api.platform.createApprovalDelegation(
        { toUserId: 'dee', fromUserId: 'mia', ...range },
        o.as('cfo'),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('escalates an overdue task once, then reports overdue tasks once', async () => {
    const o = await newOrg();
    await o.rule([
      {
        steps: [
          {
            approvers: [{ role: 'manager' }],
            mode: 'allOf',
            escalateAfterHours: 1,
            escalateTo: { role: 'cfo' },
          },
        ],
      },
      { steps: [{ approvers: [{ user: 'dee' }], escalateAfterHours: 2 }] },
    ]);
    await o.submit('bob');
    const mia = await o.only('mia');
    await o.api.platform.decideApproval({ taskId: mia.id, decision: 'approve' }, o.as('mia'));
    const later = new Date(Date.now() + 2 * 3_600_000);
    expect(await o.api.platform.escalateApprovals({ asOf: later }, o.owner)).toEqual({
      escalated: 1,
      overdue: 0,
    });
    expect(await o.tasks('max')).toHaveLength(0);
    const cfo = await o.only('cfo');
    expect(cfo.escalated).toBe(true);
    expect(await o.api.platform.escalateApprovals({ asOf: later }, o.owner)).toEqual({
      escalated: 0,
      overdue: 0,
    });
    await o.api.platform.decideApproval({ taskId: cfo.id, decision: 'approve' }, o.as('cfo'));
    const dee = await o.only('dee');
    const muchLater = new Date(Date.now() + 5 * 3_600_000);
    expect(await o.api.platform.escalateApprovals({ asOf: muchLater }, o.owner)).toEqual({
      escalated: 0,
      overdue: 1,
    });
    expect(await o.api.platform.escalateApprovals({ asOf: muchLater }, o.owner)).toEqual({
      escalated: 0,
      overdue: 0,
    });
    expect((await o.only('dee')).id).toBe(dee.id);
  });

  it('keeps an open request on the rule as it was, and shows it only to those involved', async () => {
    const o = await newOrg();
    const rule = await o.rule([{ steps: [cfoAny] }]);
    const { id } = await o.submit('bob');
    await o.api.platform.updateApprovalRule(
      {
        id: rule.id,
        rowVersion: rule.rowVersion,
        documentType: MEMO,
        name: 'Stricter',
        priority: 10,
        stages: [{ steps: [managersAll] }, { steps: [cfoAny] }] as Stage[],
      },
      o.owner,
    );
    const task = await o.only('cfo');
    const done = await o.api.platform.decideApproval(
      { taskId: task.id, decision: 'approve' },
      o.as('cfo'),
    );
    expect(done).toMatchObject({ status: 'approved', ruleName: 'Memo rule' });
    expect(await o.api.memo.get({ id }, o.owner)).toMatchObject({ status: 'posted' });

    await expect(
      o.api.platform.getApprovalRequest({ requestId: done.id }, o.as('dee')),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND' });
    const other = await newOrg();
    await expect(
      o.api.platform.getApprovalRequest({ requestId: done.id }, other.owner),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND' });
    const entry = await o.api.platform.previewApprovalRule(
      { documentType: MEMO, amount: 1n, currency: 'USD', requestedBy: 'mia' },
      o.owner,
    );
    expect(entry.ruleName).toBe('Stricter');
    expect(entry.stages[0]?.steps[0]?.users).toEqual(['max']);
  });
});
