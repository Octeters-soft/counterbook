// SPDX-License-Identifier: MIT
import { posix } from 'node:path';
import { defineConfig } from 'vitepress';

// The docs site: the Markdown in docs/ and the package READMEs, as they are,
// plus the API reference TypeDoc writes into reference/api/.

const REPOSITORY = 'https://github.com/Octeters-soft/counterbook';

const SITE_URL =
  process.env.SITE_URL ??
  (process.argv.includes('dev') ? 'http://localhost:4321' : 'https://counterbook.octeters.com');
const DOCS_URL = process.env.DOCS_URL ?? 'https://docs.counterbook.octeters.com';

export function siteLink(href: string, page: string): string {
  if (/^[a-z]+:|^#|^\//i.test(href)) return href;
  const [path = '', hash = ''] = href.split(/(?=#)/);
  // An included README (docs/packages/<name>.md) is written relative to packages/<name>/.
  const included = /^packages\/([\w-]+)\.md$/.exec(page);
  const base = included ? `packages/${included[1] ?? ''}` : posix.dirname(`docs/${page}`);
  const target = posix.normalize(posix.join(base, path));
  const readme = /^packages\/([\w-]+)\/README(?:\.md)?$/.exec(target);
  if (readme) return `/packages/${readme[1] ?? ''}${hash}`;
  if (target.startsWith('docs/') && /\.md$|\/$/.test(target)) {
    return `/${target.slice('docs/'.length).replace(/(?:README)?\.md$/, '')}${hash}`;
  }
  if (target.startsWith('../')) return href;
  return `${REPOSITORY}/${target.endsWith('/') ? 'tree' : 'blob'}/main/${target}${hash}`;
}

const packages = [
  ['counterbook', 'The umbrella package'],
  ['core', 'core'],
  ['platform', 'platform'],
  ['ledger', 'ledger'],
  ['party', 'party'],
  ['item', 'item'],
  ['accounting', 'accounting'],
  ['inventory', 'inventory'],
  ['budget', 'budget'],
  ['procurement', 'procurement'],
  ['client', 'client'],
  ['test-utils', 'test-utils'],
] as const;

const guides = [
  ['getting-started', 'Getting started'],
  ['mounting', 'Mount it in your app'],
  ['first-organization', 'The first organization'],
  ['plugins', 'Which plugins to register'],
  ['installing', 'Installing'],
  ['ledger', 'Using the ledger'],
  ['party', 'Parties'],
  ['accounting', 'Accounting'],
  ['item', 'Items'],
  ['idempotency-and-pii', 'Retries, offline clients and personal data'],
  ['access-control', 'Access control'],
  ['approvals', 'Approvals'],
  ['pii-encryption', 'Encrypting personal data'],
  ['client', 'The typed client'],
] as const;

export default defineConfig({
  title: 'Counter Book',
  description: 'Headless business-core plugins for TypeScript',
  base: process.env.DOCS_BASE ?? '/',
  head: [
    [
      'link',
      { rel: 'icon', type: 'image/svg+xml', href: `${process.env.DOCS_BASE ?? '/'}favicon.svg` },
    ],
  ],
  cleanUrls: true,
  lastUpdated: false,
  sitemap: { hostname: DOCS_URL },
  srcExclude: ['node_modules/**', 'scripts/**', 'snippets/**', '.snippets/**'],
  // The folder indexes are README.md files, so GitHub shows them too.
  rewrites: {
    'guides/README.md': 'guides/index.md',
    'reference/README.md': 'reference/index.md',
  },
  markdown: {
    // The landing page's code colours.
    theme: { light: 'vitesse-light', dark: 'vitesse-dark' },
    config(md) {
      md.core.ruler.push('repository-links', (state) => {
        const page = (state.env as { relativePath?: string }).relativePath ?? '';
        for (const token of state.tokens) {
          for (const child of token.children ?? []) {
            if (child.type !== 'link_open') continue;
            const href = child.attrGet('href');
            if (href) child.attrSet('href', siteLink(href, page));
          }
        }
      });
    },
  },
  themeConfig: {
    logo: { light: '/logo-light.svg', dark: '/logo-dark.svg', alt: '' },
    logoLink: SITE_URL,
    nav: [
      { text: 'Guides', link: '/guides/installing' },
      { text: 'Packages', link: '/packages/counterbook' },
      { text: 'API', link: '/reference/' },
    ],
    sidebar: {
      '/guides/': [
        {
          text: 'Guides',
          items: guides.map(([file, text]) => ({ text, link: `/guides/${file}` })),
        },
      ],
      '/packages/': [
        {
          text: 'Packages',
          items: packages.map(([dir, text]) => ({ text, link: `/packages/${dir}` })),
        },
      ],
    },
    search: { provider: 'local' },
    outline: { level: [2, 3] },
  },
});
