// SPDX-License-Identifier: MIT
import type { IdentityProvider } from './model.js';
import { simpleIdentity } from './identity.js';

/** Header `headerIdentity` trusts as the user id. */
export const USER_HEADER = 'x-counterbook-user';

/**
 * For demos and tests only: trusts the `x-counterbook-user` header as the user, so anyone can
 * claim any user. Never use it where a request can come from outside your own process.
 */
export function headerIdentity(): IdentityProvider {
  if (process.env.NODE_ENV === 'production') {
    console.warn(
      `@counterbook/platform/dev headerIdentity() trusts the ${USER_HEADER} header; do not use it in production`,
    );
  }
  return simpleIdentity({
    resolveUser: (request) => {
      const userId = request.headers.get(USER_HEADER);
      return Promise.resolve(userId ? { userId } : null);
    },
  });
}
