# Items

`counterbook/item` keeps the catalogue. It does not keep quantities or money. Inventory will post
quantities to the ledger's stock book, and procurement will turn prices into bills.

## Units

`createUnit` registers a unit (`kg`, `bag`). `setUnitConversion` says how two units relate for
every item: `{ fromUnitId, toUnitId, factor }` means one `from` equals `factor` of `to`. The
reverse is implied. A second path between the same units is rejected.

`setItemUnitConversion` is the same shape for one item, and it replaces the global conversion for
that pair. `convert` multiplies the quantity along the path.

## Items and categories

Built-in types are `stock` (tracked), `nonStock`, `service` and `asset`. A plugin can contribute
more through `item.types`. A tracked type requires `stockUnitId`. Purchase and issue units default
to the stock unit.

`valuationMethod` on an item wins. Otherwise the category is walked to the root, and then the
organization default from `setDefaultValuationMethod`. The default is moving average.

`deleteItem` is refused when a plugin's `item.referenceChecks` contribution says the item is in
use. Deactivate it instead, with `updateItem`.

## Prices

`recordPrice` appends a price for an item, a unit, a currency and a date. Pass
`supplierPartyId` for a supplier price. Omit it for the organization's list price. `priceAt`
returns the latest row whose date is on or before `asOf`. The supplier id is stored as text.
Item does not depend on party.
