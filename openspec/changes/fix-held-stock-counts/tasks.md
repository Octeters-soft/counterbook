## 1. Difference at submission

- [x] 1.1 In `submitCount`, lock the items' stock, store every line's difference in `quantity_difference` and reload the lines before posting or returning (design D1). Verify: a held count's `submitCount` response and `getCount` both show the differences
- [x] 1.2 Make `postCount` lock all the count's items before reading them, then apply the stored difference, computing it only when none is stored. Verify: tests for issue while waiting, receipt while waiting, insufficient stock, and a held row with no difference
- [x] 1.3 On rejection, clear the counted quantities and differences (design D4). Verify: tests that resubmitting at once is refused with `uncounted_lines`, and that a recount posts correctly
- [x] 1.4 Value the approval amount by design D5. Verify: a test that found stock of an item with nothing on hand, given a unit cost, is held

## 2. Posting date

- [x] 2.1 On approval, date the adjustments by design D2. Verify: tests that an issue dated after the count no longer blocks approval, including one posting at the same moment, that no revaluation is made, and that posting on submission still raises `STOCK_BACKDATED`

## 3. One pending count

- [x] 3.1 Add `INVENTORY_COUNT_PENDING` to `model.ts` and refuse in `submitCount` (design D3). Verify: tests for the same item, another store, another item, two submissions at the same time, and submission after the first is rejected or cancelled

## 4. Release 0.5.1

- [x] 4.1 Update the Counts entry in `packages/inventory/README.md`: enter pending receipts and issues before counting, submit right after counting, the difference is fixed at submission, and a rejected count is counted again. Verify: the docs snippet check passes
- [x] 4.2 Add a changeset for `counterbook` (`pnpm changeset`, patch) that lists the behaviour changes and tells hosts to reject counts pending at upgrade and count again. Verify: `COUNTERBOOK_TEST_DATABASE_URL=… pnpm check` and `pnpm check:pack` pass
- [ ] 4.3 Merge the change by the usual branch and pull request. Verify: CI passes and the pull request is merged
- [ ] 4.4 Run `pnpm version-packages`, get the result onto `main`, then tag that commit `v0.5.1` and push the tag. Verify: the Release workflow passes and `npm view counterbook version` shows 0.5.1
- [ ] 4.5 Tell the construction-erp-v2 team to bump the catalog to 0.5.1 (its task 7.1), to reject and recount pending counts, and that late-entered movements are applied twice. Verify: their catalog pins 0.5.1
