# Installing

Counter Book is one package on npm. It brings every part at one matching version, plus the
`counterbook` CLI.

## 1. Install

```bash
pnpm add counterbook drizzle-orm pg
```

npm and yarn work too. In `0.x` a minor version may break your code, so pin the exact version
in `package.json` (`"0.1.0"`, not `"^0.1.0"`).

Import each part from its own path: `counterbook` (core), `counterbook/platform`, `/ledger`,
`/party`, `/item`, `/accounting`, `/inventory`, `/budget`, `/procurement` and `/client`, plus
each part's other subpaths (`/platform/better-auth`, `/ledger/schema` …).

**Optional peer dependencies to add yourself:**

- `better-auth` (`^1.7.30`), if you use `counterbook/platform/better-auth`.
- `vitest` (4 or later), `testcontainers` and `@testcontainers/postgresql`, for
  `counterbook/test-utils`. Its test databases start PostgreSQL in Docker through
  Testcontainers, unless `COUNTERBOOK_TEST_DATABASE_URL` points at a server.

## 2. Migrate after every install or upgrade

Each part ships its migrations. After installing or upgrading, apply them:

```bash
pnpm exec counterbook migrate --config ./counterbook.config.js
```

Or call `await core.migrate()` at startup. The changelog says when a version brings migrations.
In `0.x`, a minor version may break your code; a patch never does.

## For maintainers: releasing

The workspace keeps one private package per part. `scripts/bundle.mjs` combines them into the
one published package, in `packages/counterbook/pkg`.

1. Each change comes with a changeset for `counterbook`: `pnpm changeset`.
2. To release, run `pnpm version-packages`. It bumps the version and writes the changelog.
   Commit the result on `main`.
3. Tag that commit and push the tag:

   ```bash
   git tag v0.1.0 && git push origin v0.1.0
   ```

4. The **Release** workflow checks that the tag matches the version, runs the full gate and the
   pack check, then publishes to npm. A version like `0.2.0-rc.0` goes out under the `rc`
   dist-tag; a plain version goes out as `latest`. A published version cannot be replaced, only
   followed by a new one.

`pnpm check:pack` runs the pack check locally after `pnpm build`: it bundles, packs, installs
the tarball into a fresh project, and imports and type-checks every export path.
