#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The `counterbook` CLI in the workspace: runs core's own CLI. The published package points its
// `bin` straight at core's CLI (scripts/bundle.mjs).
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const corePackage = createRequire(import.meta.url).resolve('@counterbook/core/package.json');
await import(pathToFileURL(join(dirname(corePackage), 'dist', 'cli.js')).href);
