// SPDX-License-Identifier: MIT
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@counterbook/core': fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      '@counterbook/test-utils': fileURLToPath(
        new URL('../test-utils/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    globalSetup: ['../test-utils/src/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
