# Which plugins to register

Pass `createCore` only the plugins you use. Each plugin's `dependsOn` is checked at startup.
Omit one and `createCore` throws `CORE_CONFIG_INVALID`.

A plugin that depends on accounting also needs party, because accounting depends on party.
The table is that closure. The "Declares" column is the `dependsOn` on the plugin itself, which
is the name in the error.

| You want                      | Register                 | Declares                                           | Closure you must also pass |
| ----------------------------- | ------------------------ | -------------------------------------------------- | -------------------------- |
| Nothing but the ledger        | `ledger()`               | —                                                  | —                          |
| Customers and suppliers       | `party()`                | —                                                  | —                          |
| Products                      | `item()`                 | —                                                  | —                          |
| Journals and reports          | `accounting()`           | ledger, party                                      | —                          |
| Budgets                       | `budget()`               | ledger, accounting                                 | party                      |
| Stock                         | `inventory()`            | ledger, accounting, item                           | party                      |
| Purchase orders through bills | `procurement()`          | ledger, accounting, party, item, inventory, budget | —                          |
| Checked calls                 | `platform({ identity })` | —                                                  | —                          |

Platform, ledger, party, and item declare no plugin dependency. Platform is what checks calls.
Without it, the host supplies an authorizer. A core with no authorizer also fails with
`CORE_CONFIG_INVALID`. Tests use `allowAllAuthorizer()` from `counterbook/test-utils`. Roles
and the two identity pathways are in [Access control](access-control.md).

Stock, with the closure filled in:

```ts
import { createCore } from 'counterbook';
import { accounting } from 'counterbook/accounting';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { platform } from 'counterbook/platform';

const core = createCore({
  database,
  plugins: [platform({ identity }), ledger(), party(), item(), accounting(), inventory()],
});
```

A test core that does not check permissions:

```ts
import { createCore } from 'counterbook';
import { ledger } from 'counterbook/ledger';
import { allowAllAuthorizer } from 'counterbook/test-utils';

const core = createCore({
  database,
  plugins: [ledger(), allowAllAuthorizer()],
});
```

How stock, budgets, and purchasing behave once they are registered:

- [Inventory](../../packages/inventory/README.md)
- [Budget](../../packages/budget/README.md)
- [Procurement](../../packages/procurement/README.md)

The full composition is [`examples/host-app`](../../examples/host-app/). `hostPlugins()` allows
every call while `hostPluginsWithPlatform` is the integrator path.
