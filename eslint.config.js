// SPDX-License-Identifier: MIT
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      'packages/counterbook/pkg/**',
      '**/coverage/**',
      'docs/.snippets/**',
      'docs/.vitepress/cache/**',
      'docs/.vitepress/dist/**',
      'docs/reference/api/**',
      '**/.nx/**',
      '**/migrations/**',
      'site/.astro/**',
      '**/.wrangler/**',
    ],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Function']",
          message: 'Dynamic code evaluation is not allowed.',
        },
        {
          selector: "CallExpression[callee.name='Function']",
          message: 'Dynamic code evaluation is not allowed.',
        },
      ],
      'no-eval': 'error',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // A plugin's client and endpoint list are bundled into browsers, so only
    // type imports may reach server code from them.
    files: ['packages/*/src/{client,endpoints}.ts', 'examples/*/src/{client,endpoints}.ts'],
    ignores: ['packages/client/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!(@counterbook|counterbook)/client$|\\./endpoints\\.js$)',
              allowTypeImports: true,
              message:
                'Browser-safe module: import only the client package and ./endpoints.js at runtime; use `import type` for anything else.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts', '**/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
);
