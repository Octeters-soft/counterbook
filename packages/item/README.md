# Counter Book · item

Items, categories, units of measure, conversions and price history. Inventory and procurement
consume this package. Item does not post stock or money. Guide: [Items](../../docs/guides/item.md).

## Quick start

```ts
import { createCore } from 'counterbook';
import { item } from 'counterbook/item';

const core = createCore({ database, plugins: [item(), myPlugin()] });
const api = core.api.item;

const kg = await api.createUnit({ code: 'kg', name: 'Kilogram' }, ctx);
const rice = await api.createItem({ type: 'stock', name: 'Rice', stockUnitId: kg.id }, ctx);
```

A stock item needs a stock unit. `service`, `nonStock`, `asset`, and types contributed to
`item.types` do not. Valuation resolves from the item, then its category chain, then the
organization default (`movingAverage`, or `fifo`). One bag = 50 kg is an item conversion; 1 kg =
1000 g is a global conversion. `convert` walks both. Price history is per item, unit, supplier
and date. A missing supplier is the organization's own list price.
