# Approvals

Platform's approvals engine decides who must approve a submitted document before it posts:
rules per document type, conditions as data, stages and steps, named approvers, delegation,
escalation and a full history.

## How it fits

Accounting, budget, inventory, procurement and plugins like the events agency already **hold**
a submitted document when a submission check says so, and release it with a `resume…`
service. The engine takes over that release:

1. A user submits a document. Platform's check (`platform.approvals`) finds the rule for its
   type. No rule: the document goes through, and nothing is recorded.
2. A rule matches: platform opens an **approval request**, assigns the first stage's tasks, and
   the document is held (`holdReason: "approval:<requestId>"`).
3. Approvers decide their tasks. When the last stage completes, platform releases the document
   through the family's own resume service, in the same transaction. A rejection sends it back
   to draft with the comment as the reason.

While a request is open, the family's `resume…` service refuses with `APPROVAL_PENDING`, for
everyone, the owner included. Cancelling a held document cancels its request.

## Turn it on

Each family exports a descriptor. List the ones to put under approval:

```ts
import { accounting, accountingApprovables } from 'counterbook/accounting';
import { procurement, procurementApprovables } from 'counterbook/procurement';
import { platform } from 'counterbook/platform';

const plugins = [
  platform({
    identity,
    approvals: { documents: [accountingApprovables, procurementApprovables] },
  }),
  accounting(),
  procurement(),
];
```

| Descriptor                | Document types                                                |
| ------------------------- | ------------------------------------------------------------- |
| `accountingApprovables`   | Every accounting document (journals, invoices, bills, notes…) |
| `budgetApprovables`       | `budget.budget` (first approval and revisions)                |
| `inventoryApprovables`    | Stock movements (`inventory.<kind>`) and `inventory.count`    |
| `procurementApprovables`  | `procurement.requisition`, `.comparison`, `.order`            |
| `eventsAgencyApprovables` | `events-agency.quote` (the industry plugin example)           |

A family you do not list keeps today's behaviour: a person with its resume permission releases
held documents.

### Your own document type

A plugin that holds its own documents writes one `ApprovableDocuments` value (the type is in
`counterbook/accounting`): its document types, its check point, its resume and cancel
services, and a `resume` function that calls its own resume service through `ctx.plugin`. See
`examples/industry-plugin-example/src/approvables.ts`.

## Rules

```ts
await api.platform.createApprovalRule(
  {
    documentType: 'accounting.journal',
    name: 'Large journals',
    priority: 10, // the highest matching priority wins
    condition: { amountGte: '1000.00' },
    stages: [
      { steps: [{ approvers: [{ role: 'controller' }], mode: 'anyOf' }] },
      {
        steps: [{ approvers: [{ role: 'cfo' }] }],
        when: { amountGte: '50000.00' }, // skipped for smaller amounts
        finalSignOff: true,
      },
    ],
  },
  ctx,
);
```

- **Stages** run in order; the **steps** of a stage run in parallel. A step completes with one
  approval (`anyOf`, the default) or with every approver's (`allOf`).
- **Approvers:** `{ role: 'key' }` is every member granted that role organization-wide; add
  `scope: 'document'` to include grants at the document's scopes (its branch, and above).
  `{ user: 'id' }` names one member.
- **Final sign-off** (last stage only): nobody who approved an earlier stage may approve it.
- **Self-approval** is off unless the rule sets `allowSelfApproval: true`: the submitter and the
  document's creator are never approvers of their own document.
- A rule is copied onto each request when it opens. Editing or deactivating the rule later never
  changes an open request.
- `previewApprovalRule` shows which rule a document would get and who each step resolves to.

### Conditions

| Condition                                        | True when                                      |
| ------------------------------------------------ | ---------------------------------------------- |
| `{ all: [...] }`, `{ any: [...] }`, `{ not: c }` | Combinations                                   |
| `{ amountGte: '1000.00' }`, `{ amountLt: … }`    | The amount in the functional currency compares |
| `{ scopeIn: [id], includeDescendants: true }`    | The document's branch (or one below it)        |
| `{ dimensionIn: { key, values } }`               | A dimension value is one of these              |
| `{ partyIn: [partyId] }`                         | The document's party is one of these           |
| `{ predicate: 'id', params: {} }`                | A contributed predicate returns true           |

Amounts compare in the organization's functional currency. When a document in another currency
has no functional amount, amount conditions count as **true**, so the stricter path applies.

Plugins contribute predicates to `approvalPredicatesPoint`:

```ts
import { contribute } from 'counterbook';
import { approvalPredicatesPoint } from 'counterbook/platform';
import { z } from 'zod';

declare function isGovernmentSupplier(partyId: string | undefined): Promise<boolean>;

contribute(approvalPredicatesPoint, {
  id: 'examplestan.governmentSupplier',
  params: z.object({}),
  evaluate: async (_ctx, subject) => isGovernmentSupplier(subject.partyId),
});
```

A predicate runs in the submitting transaction and must only read. A rule naming an unknown
predicate is refused when it is saved, and fails the submission if the predicate disappears
later.

## Deciding, delegating, escalating

| Service                    | Who                                      | What                                      |
| -------------------------- | ---------------------------------------- | ----------------------------------------- |
| `listMyApprovalTasks`      | every member                             | Your open tasks, with the document        |
| `decideApproval`           | the task's assignee                      | `approve` or `reject`, with a comment     |
| `reassignApprovalTask`     | the assignee, or `approval.manage`       | Hand one task to another member           |
| `createApprovalDelegation` | every member (others: `approval.manage`) | Hand your approvals over for a time range |
| `cancelApprovalRequest`    | the requester, or `approval.manage`      | Withdraw; the document returns to draft   |
| `getApprovalRequest`       | requester, approvers, `approval.read`    | The request, its tasks and full history   |
| `escalateApprovals`        | `platform.approval.escalate`             | The scan your scheduler runs              |

- A delegation applies when a task is assigned; it is followed one hop, and never to the
  requester.
- A step may set `escalateAfterHours` and `escalateTo`. Run `escalateApprovals({ asOf })` on a
  schedule (an API key may hold `platform.approval.escalate`). An overdue task moves to its
  escalation target once; a task with no target, or one already escalated, emits
  `platform.approval.overdue` once, for your reminders.
- If a later stage resolves to nobody (grants changed since submission), its tasks go to the
  organization's owner, and the history says so. At submission, a stage with nobody fails the
  submission with `APPROVAL_NO_APPROVER`.
- One approval releases the whole submission, even if another check (a budget overspend, a
  country-pack limit) also held it. Those holds stay in the audit trail.

Events: `platform.approval.requested`, `.taskAssigned`, `.decided`, `.overdue`.
