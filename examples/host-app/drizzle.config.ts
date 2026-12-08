// SPDX-License-Identifier: MIT
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/audit-schema.ts',
  out: './migrations',
  schemaFilter: ['host_audit'],
});
