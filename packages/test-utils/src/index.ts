// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { authorizerPoint, contribute, definePlugin } from '@counterbook/core';
import type { Actor, CallContext } from '@counterbook/core';

export { createTestCore, testDatabaseUrl } from './core.js';
export type { TestCore, TestCoreConfig } from './core.js';
export { createTestDatabase, hashMigrationFolders } from './database.js';
export type { TestDatabase } from './database.js';

export function allowAllAuthorizer() {
  return definePlugin({
    id: 'test-authorizer',
    version: '0.0.0',
    contributes: [contribute(authorizerPoint, { check: () => Promise.resolve(true) })],
  });
}

export function testAuthorizer(check: (permission: string, actor: Actor) => boolean) {
  return definePlugin({
    id: 'test-authorizer',
    version: '0.0.0',
    contributes: [
      contribute(authorizerPoint, {
        check: (req) => Promise.resolve(check(req.permission, req.actor)),
      }),
    ],
  });
}

export function testOrganizationId(): string {
  return `org_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function testUser(userId = `user_${randomUUID().slice(0, 8)}`): Actor {
  return { type: 'user', userId };
}

export function systemActor(reason = 'test'): Actor {
  return { type: 'system', reason };
}

export function testCallContext(overrides: Partial<CallContext> = {}): CallContext {
  return { actor: testUser(), organizationId: testOrganizationId(), ...overrides };
}
