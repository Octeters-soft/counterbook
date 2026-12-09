// SPDX-License-Identifier: MIT
import pkg from '../../packages/counterbook/package.json';

/**
 * Reads a URL from the environment. In `astro dev` a missing value falls back to the local
 * server, so the page works out of the box; a production build without it fails, so a deploy
 * can never ship links to localhost.
 */
function url(name: 'PUBLIC_SITE_URL' | 'PUBLIC_DOCS_URL', devFallback: string): string {
  const value = import.meta.env[name];
  if (value) return value.replace(/\/+$/, '');
  if (import.meta.env.DEV) return devFallback;
  throw new Error(`${name} is not set. Copy site/.env.example to site/.env or set it in the host.`);
}

/** The landing page (root domain). */
export const SITE_URL = url('PUBLIC_SITE_URL', 'http://localhost:4321');
/** The docs site (docs subdomain); `pnpm --filter @counterbook-examples/docs docs:dev` serves it on 5173. */
export const DOCS_URL = url('PUBLIC_DOCS_URL', 'http://localhost:5173');

export const VERSION = pkg.version;
export const REPO_URL = 'https://github.com/Octeters-soft/counterbook';
export const NPM_URL = 'https://www.npmjs.com/package/counterbook';
export const CHANGELOG_URL = `${REPO_URL}/blob/main/packages/counterbook/CHANGELOG.md`;
export const OCTETERS_URL = 'https://github.com/Octeters-soft';

/** A page on the docs site, such as `docs('/guides/getting-started')`. */
export const docs = (path: string): string => `${DOCS_URL}${path}`;
