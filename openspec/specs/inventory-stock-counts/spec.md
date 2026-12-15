# inventory-stock-counts Specification

## Purpose

How a stock count's difference is fixed at submission, approved and posted, so that stock moving while a count is held does not undo the correction.

## Requirements

### Requirement: The difference is fixed at submission

Submitting a count SHALL store each line's difference, `counted − on hand` at submission. Posting MUST apply that difference to the stock on hand at posting. The difference SHALL be returned while the count is held. A held count with no stored difference, submitted before the upgrade, SHALL post `counted − on hand` at approval.

#### Scenario: Issue while the count waits

- **WHEN** 400 is counted against 1,100, the count is held, 10 are issued and the count is approved
- **THEN** 390 is on hand and the stock book agrees with the GL

#### Scenario: Receipt while the count waits

- **WHEN** 400 is counted against 1,100, the count is held, 50 are received and the count is approved
- **THEN** 450 is on hand

#### Scenario: Approver sees the difference

- **WHEN** 400 is counted against 1,100 and the count is held
- **THEN** the submission response and a later read show a difference of −700

#### Scenario: Count held before the upgrade

- **WHEN** a held count with no stored difference is approved
- **THEN** the on-hand quantity becomes the counted quantity

#### Scenario: Not enough stock left

- **WHEN** a held count removes 700 and only 600 remain at approval
- **THEN** approval fails with `INVENTORY_INSUFFICIENT_STOCK`, no stock changes and the count stays submitted

### Requirement: Rejection requires a recount

Rejecting a held count SHALL return it to draft with no counted quantities or differences. It MUST NOT be submitted again until every line has been counted again.

#### Scenario: Resubmitted without recounting

- **WHEN** a held count is rejected and submitted again with no new quantities
- **THEN** it is refused because its lines are uncounted

#### Scenario: Recounted after rejection

- **WHEN** 400 is counted against 1,100, the count is rejected, 10 are issued, 390 is recorded, and it is submitted and approved
- **THEN** 390 is on hand

### Requirement: Found stock counts towards the approval amount

The amount given to the submission checks SHALL value a gain with a unit cost at that unit cost.

#### Scenario: Found stock of an item with nothing on hand

- **WHEN** a count finds stock of an item with none on hand, with a unit cost that puts the value over the approval limit
- **THEN** the count is held

### Requirement: Later movements do not stop approval

Approving a held count SHALL post its adjustments on the later of the count's posting date and the latest movement date of the items that differ, without needing `inventory.backdate`.

#### Scenario: Issue dated after the count

- **WHEN** a count dated 15 March is held, an issue dated 16 March posts, and the count is approved
- **THEN** the adjustment is dated 16 March, the count keeps 15 March and no revaluation is made

#### Scenario: Issue posted during approval

- **WHEN** a held count dated 15 March is approved while an issue of the same item dated 16 March is posting
- **THEN** both succeed

#### Scenario: Posting on submission is unchanged

- **WHEN** a count that needs no approval is dated before an item's latest movement, by a caller without `inventory.backdate`
- **THEN** it fails with `STOCK_BACKDATED`

### Requirement: One pending count per item and location

Submitting a count SHALL be refused with `INVENTORY_COUNT_PENDING` when another submitted count at the same location holds one of its items.

#### Scenario: Second count of the same item

- **WHEN** a count of rice at the main store is held and another count of rice there is submitted
- **THEN** the second is refused and names the first

#### Scenario: Two submissions at the same time

- **WHEN** two counts of rice at the main store that need approval are submitted at once
- **THEN** one is held and the other is refused

#### Scenario: First count rejected or cancelled

- **WHEN** the held count of rice is rejected or cancelled and another count of rice there is submitted
- **THEN** the other is accepted

#### Scenario: Other store or item

- **WHEN** the second count is of rice at another store, or of flour at the main store
- **THEN** it is accepted
