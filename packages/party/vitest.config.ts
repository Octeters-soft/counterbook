// SPDX-License-Identifier: MIT
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['@counterbook/test-utils/global-setup'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
