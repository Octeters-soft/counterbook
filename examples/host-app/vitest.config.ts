// SPDX-License-Identifier: MIT
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['counterbook/test-utils/global-setup'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
