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

## Deploy to Cloudflare Pages

Create a Pages project connected to this repository with:

| Setting                | Value                                                   |
| ---------------------- | ------------------------------------------------------- |
| Framework preset       | Astro                                                   |
| Root directory         | _(empty: the repository root)_                          |
| Build command          | `pnpm --filter @counterbook-examples/site build`        |
| Build output directory | `site/dist`                                             |
| Environment variables  | `PUBLIC_SITE_URL`, `PUBLIC_DOCS_URL`, `NODE_VERSION=22` |

Add the root domain as the project's custom domain. [`public/_headers`](public/_headers) sets
security headers and long-lived caching for hashed assets.

## Open Graph image

`public/og.png` is generated. After changing the tagline, run `node scripts/og-image.mjs`.

## Deploy the docs to Cloudflare Pages

The docs go on the `docs.` subdomain as a second Pages project from the same repository:

| Setting                | Value                                                               |
| ---------------------- | ------------------------------------------------------------------- |
| Framework preset       | VitePress                                                           |
| Root directory         | _(empty: the repository root)_                                      |
| Build command          | `pnpm build && pnpm --filter @counterbook-examples/docs docs:build` |
| Build output directory | `docs/.vitepress/dist`                                              |
| Environment variables  | `NODE_VERSION=22`; optional `SITE_URL` and `DOCS_URL` to override   |

`pnpm build` comes first because the API reference is generated from the built packages. The
docs logo links to `SITE_URL` (default `https://brandbro.site`) and the sitemap uses `DOCS_URL`
(default `https://docs.brandbro.site`). Leave `DOCS_BASE` unset so the docs are served from `/`.
