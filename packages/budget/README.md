# Counter Book · budget

Budgets per account and dimension. Approved amounts, commitments and actuals live in the
ledger's `budget` book. A general-ledger posting counts as an actual unless another plugin
claims that source.

## Quick start

```ts
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { budget } from 'counterbook/budget';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';

const core = createCore({
  database,
  plugins: [ledger(), party(), accounting(), budget(), myPlugin()],
});
const api = core.api.budget;

const draft = await api.createBudget(
  {
    code: 'OPS',
    name: 'Operations',
    from: '2026-01-01',
    to: '2026-12-31',
    policy: { requisition: 'warn', order: 'stop', actual: 'stop' },
    thresholds: [80, 100],
    lines: [{ accountId: '00000000-0000-4000-8000-000000000010', amount: 100_000n }],
  },
  ctx,
);
await api.submitBudget({ id: draft.id }, ctx);
await api.budgetReport({ budgetId: draft.id }, ctx);
```

`stop` rejects the spend (and rolls back a general-ledger journal posted in the same
transaction). `warn` posts it and emits `budget.budget.exceeded`. `ignore` posts it.
Threshold monitors emit `budget.threshold.crossed` when the line's available balance falls to
the threshold.

`releaseCommitment({ sourceId, revision })` releases what is held for a source. With `keep`,
the hold drops to that amount instead and never grows, and no policy applies, because the
amount was approved before. `consume` takes no more from a hold than it still holds, and counts
the rest as actual.

`reverseConsumption({ date, source, commitment })` takes a consumption back and, when the
commitment is named, holds its part again. It acts once for a source.

`setBudgetPolicy({ id, rowVersion, policy })` changes the `stop`, `warn` or `ignore` setting of
an approved budget without a revision. It applies from the next check. Commitments, thresholds
and monitors stay as they are. Making a stage stricter needs `budget.write`. Making any stage
weaker also needs `budget.approve`. A budget that is not approved, including one held for a
revision, is refused with `BUDGET_INVALID_TRANSITION`. A stale `rowVersion` gives
`BUDGET_VERSION_CONFLICT`. The change is audited as `budget.policy` with the old and new policy.
