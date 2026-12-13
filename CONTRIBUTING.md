# Contributing

Thanks for your interest in counterbook.

## Ground rules

- **No country or industry logic.** Tax rates, statutory rules, locale defaults and industry concepts belong in consumer packages, through extension points.
- **Clean room.** Never copy, translate or closely paraphrase code, SQL, tests or strings from copyleft projects (GPL, AGPL, LGPL, SSPL). If you studied one, say which project and which files in your pull request.
- **Discuss first.** For a new package or a significant change, open an issue before you write code.

Small fixes (a bug with a test, a typo, a dependency update) can go straight to a pull request.

## Development

```bash
corepack enable
pnpm install
pnpm check
```

`pnpm check` runs lint, the SPDX header check, the licence check, typecheck and tests. Integration
tests need Docker (Testcontainers starts PostgreSQL). Without Docker, point them at a PostgreSQL
16+ server you run yourself; each test file gets its own database there:

```bash
COUNTERBOOK_TEST_DATABASE_URL=postgres://user@localhost:5432/postgres pnpm check
```

## Pull requests

- Every source file starts with `// SPDX-License-Identifier: MIT`.
- Add a changeset (`pnpm changeset`) for any change to a published package.
- Keep package READMEs current.
- New runtime dependencies need maintainer approval and a permissive licence.
