// SPDX-License-Identifier: MIT
import type { CallContext } from '@counterbook/core';
import { ORGANIZATION_HEADER, parseScopes, SCOPE_HEADER } from './identity.js';
import type { IdentityProvider } from './model.js';

/** The part of a core the resolver needs: platform's `verifyApiKey`. */
export interface VerifyingCore {
  readonly api: {
    readonly platform: {
      verifyApiKey(
        input: { key: string },
        ctx: CallContext,
      ): Promise<{ clientId: string; organizationId: string } | null>;
    };
  };
}

/** `cbk_…`, or `oc_…` as 0.1 and 0.2 issued until 1.0. */
const BEARER = /^Bearer\s+((?:cbk|oc)_\S+)\s*$/i;

/**
 * Core's `resolveCallContext` with API keys: a request carrying
 * `Authorization: Bearer cbk_…` is its API client, in the client's own organization; any other
 * request goes to the identity. An unknown, revoked or expired key, or an organization header
 * naming another organization, gives null (401). The core may be passed as a function, since
 * the core is created with this resolver.
 */
export function apiKeyResolver(
  identity: IdentityProvider,
  core: VerifyingCore | (() => VerifyingCore),
): (request: Request) => Promise<CallContext | null> {
  return async (request) => {
    const match = BEARER.exec(request.headers.get('authorization') ?? '');
    if (!match) return identity.resolveCallContext(request);
    const target = typeof core === 'function' ? core() : core;
    const found = await target.api.platform.verifyApiKey(
      { key: match[1] as string },
      { actor: { type: 'system', reason: 'platform.apiKey' } },
    );
    if (!found) return null;
    const named = request.headers.get(ORGANIZATION_HEADER);
    if (named && named !== found.organizationId) return null;
    return {
      actor: { type: 'apiClient', clientId: found.clientId },
      organizationId: found.organizationId,
      scopes: parseScopes(request.headers.get(SCOPE_HEADER)),
    };
  };
}
