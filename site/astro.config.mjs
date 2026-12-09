// SPDX-License-Identifier: MIT
import { existsSync } from 'node:fs';
import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';

// The landing page lives on the root domain and the docs on docs.<domain>. Both URLs come from
// the environment (see .env.example), so choosing the domain is a settings change, not a code one.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  site: process.env.PUBLIC_SITE_URL ?? 'http://localhost:4321',
  integrations: [sitemap()],
  build: { inlineStylesheets: 'auto' },
});
