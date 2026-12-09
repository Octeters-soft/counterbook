# Counter Book landing page

The marketing site for the root domain, built with [Astro](https://astro.build). The docs are a
separate VitePress site in [`docs/`](../docs) and are served from the `docs.` subdomain; every
"Docs" link on this page points there.

## Develop

```bash
pnpm install                                   # from the repository root
pnpm --filter @counterbook-examples/site dev   # http://localhost:4321
```

In development the docs links point to `http://localhost:5173`, where
`pnpm --filter @counterbook-examples/docs docs:dev` serves the docs.

## Configure

Two environment variables, read at build time (see [`.env.example`](.env.example)):

| Variable          | Example                      | Used for                                 |
| ----------------- | ---------------------------- | ---------------------------------------- |
| `PUBLIC_SITE_URL` | `https://brandbro.site`      | Canonical links, Open Graph, the sitemap |
| `PUBLIC_DOCS_URL` | `https://docs.brandbro.site` | Every link into the docs                 |

A production build fails if either is missing, so a deploy cannot ship links to localhost.
The version badge reads `packages/counterbook/package.json`, so it updates with each release.

## Build

```bash
PUBLIC_SITE_URL=https://brandbro.site PUBLIC_DOCS_URL=https://docs.brandbro.site \
  pnpm --filter @counterbook-examples/site build   # writes site/dist
```

The site is not an Nx target (`"nx": { "includedScripts": [] }`), so `pnpm build` and CI for the
library do not build it.

## Deploy to Cloudflare (Workers Builds)

The landing page and the docs are two static-assets Workers built from this repository. Each has
a `wrangler.jsonc` ([site](wrangler.jsonc), [docs](../docs/wrangler.jsonc)) that names the
Worker and the folder to upload. Create each Worker from **Workers & Pages → Create → Import a
repository**, then set:

| Setting         | Landing page (`counterbook-site`)                            | Docs (`counterbook-docs`)                                           |
| --------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| Root directory  | `/`                                                          | `/`                                                                 |
| Build command   | `pnpm --filter @counterbook-examples/site build`             | `pnpm build && pnpm --filter @counterbook-examples/docs docs:build` |
| Deploy command  | `npx wrangler deploy --config site/wrangler.jsonc`           | `npx wrangler deploy --config docs/wrangler.jsonc`                  |
| Build variables | `PUBLIC_SITE_URL`, `PUBLIC_DOCS_URL`, `PNPM_VERSION=10.28.0` | `PNPM_VERSION=10.28.0`; optional `SITE_URL`, `DOCS_URL`             |
| Custom domain   | `brandbro.site`                                              | `docs.brandbro.site`                                                |

- The Worker's name in the dashboard must match `name` in its `wrangler.jsonc`.
- Variables are build variables (plain text), not runtime ones: both sites are static.
- The root directory stays `/` because pnpm installs the whole workspace; `--config` tells
  Wrangler which project to deploy. Without it, Wrangler stops at the workspace root.
- The docs build runs `pnpm build` first because the API reference is generated from the built
  packages. The docs logo links to `SITE_URL` (default `https://brandbro.site`) and the sitemap
  uses `DOCS_URL` (default `https://docs.brandbro.site`). Leave `DOCS_BASE` unset.
- [`public/_headers`](public/_headers) sets security headers and long-lived caching for hashed
  assets.
- Optional build watch paths: `site/*` and `packages/counterbook/package.json` for the landing
  page (the version badge reads it), `docs/*` and `packages/*` for the docs.

## Open Graph image

`public/og.png` is generated. After changing the tagline, run `node scripts/og-image.mjs`.
