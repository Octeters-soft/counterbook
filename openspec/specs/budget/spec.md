# budget Specification

## Purpose

TBD - created by archiving change procurement-for-host-apps. Update Purpose after archive.

## Requirements

### Requirement: The policy of an approved budget can change

`setBudgetPolicy({ id, rowVersion, policy })` SHALL replace the control policy (`requisition`, `order` and `actual`, each `stop`, `warn` or `ignore`) of a budget in `approved` status. It MUST need `budget.write`. When any stage moves to a weaker action (`stop` to `warn` or `ignore`, or `warn` to `ignore`), it MUST also need `budget.approve`. A budget in any other status MUST fail with `BUDGET_INVALID_TRANSITION`. A stale `rowVersion` MUST fail with `BUDGET_VERSION_CONFLICT`. The call MUST add 1 to `rowVersion` and write an audit entry `budget.policy` with the old and new policy. It MUST NOT change `thresholds`, lines, funding or commitments. The new policy MUST apply from the next `check`, `commit` or `consume`.

#### Scenario: Warn becomes stop

- **WHEN** an approved budget has `order: warn` and an order that is over the budget is committed
- **THEN** the commit succeeds and `budget.exceeded` is emitted
- **AND WHEN** `setBudgetPolicy` sets `order: stop`
- **THEN** the next over-budget commit fails with `BUDGET_EXCEEDED`

#### Scenario: Existing commitments stay

- **WHEN** the policy changes to `stop` while an over-budget commitment exists
- **THEN** the commitment stays and the figures do not change

#### Scenario: Weaken needs approval permission

- **WHEN** a caller with `budget.write` and without `budget.approve` sets `order: stop` to `warn`
- **THEN** the call is refused with 403 `FORBIDDEN`
- **AND** the policy does not change

#### Scenario: Strengthen with write only

- **WHEN** a caller with `budget.write` and without `budget.approve` sets `order: warn` to `stop`
- **THEN** the call succeeds

#### Scenario: Not approved

- **WHEN** the budget is a draft, closed, or held for a revision
- **THEN** the call fails with `BUDGET_INVALID_TRANSITION`

#### Scenario: Stale version

- **WHEN** the budget changed after the caller read it
- **THEN** the call fails with `BUDGET_VERSION_CONFLICT`

#### Scenario: Audit

- **WHEN** the policy changes
- **THEN** an audit entry `budget.policy` holds the old and new policy

#### Scenario: Thresholds stay

- **WHEN** the policy changes
- **THEN** `thresholds` and the ledger monitors do not change

### Requirement: A hold can be lowered

`releaseCommitment` SHALL accept `keep`. The hold MUST drop to that amount and MUST NOT grow. No policy applies to the kept amount, and the source and revision stay the same.

#### Scenario: Keep part of a hold

- **WHEN** 500 is held and `keep` is 300
- **THEN** 300 stays committed and 200 is available again

#### Scenario: Keep more than is held

- **WHEN** 500 is held and `keep` is 600
- **THEN** 500 stays committed

### Requirement: A consumption takes no more than the hold

`consume` SHALL take from a hold the smaller of `orderAmount` and what the hold still holds, and MUST record the rest of `amount` as actual. A repeat of the same consumption MUST take what the first one took.

#### Scenario: Above the hold

- **WHEN** 500 is held and a consumption names 525 of it
- **THEN** 500 is taken from the hold and 25 is actual

#### Scenario: Released or spent hold

- **WHEN** the hold is released or fully taken
- **THEN** the whole amount is actual

### Requirement: A consumption can be reversed

`reverseConsumption` SHALL take back what a source consumed on every budget line it wrote to, once. When a commitment is named, it MUST hold again what was taken from it, unless the budget is closed or the line removed. No policy applies.

#### Scenario: Reverse twice

- **WHEN** a consumption is reversed two times
- **THEN** the figures are the same as after the first time
