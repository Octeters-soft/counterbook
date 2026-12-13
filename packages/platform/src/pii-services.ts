// SPDX-License-Identifier: MIT
import { defineService } from '@counterbook/core';
import { z } from 'zod';

const Count = z.number().int().nonnegative();

export const PiiKeyStatusOutput = z.object({
  keys: z.array(z.object({ keyId: z.string(), values: Count })),
  searchKeys: z.array(z.object({ searchKeyId: z.string(), values: Count })),
  /** Values in the format 0.1 and 0.2 wrote; `rekeyPii` rewrites them. */
  staleFormat: Count,
});

/** Key status and re-encryption of the PII store. */
export const piiServices = {
  piiKeyStatus: defineService({
    input: z.object({}),
    output: PiiKeyStatusOutput,
    permission: 'platform.pii.manage',
    kind: 'query',
    organizationWide: true,
    async handler(_input, ctx) {
      const status = await ctx.pii.keyStatus();
      return {
        keys: [...status.keys],
        searchKeys: [...status.searchKeys],
        staleFormat: status.staleFormat,
      };
    },
  }),

  rekeyPii: defineService({
    input: z.object({ limit: z.number().int().min(1).max(5000).optional() }),
    output: z.object({ rekeyed: Count, remaining: Count }),
    permission: 'platform.pii.manage',
    kind: 'mutation',
    organizationWide: true,
    async handler(input, ctx) {
      const result = await ctx.pii.rekey(input.limit === undefined ? {} : { limit: input.limit });
      if (result.rekeyed > 0) {
        await ctx.audit({
          action: 'platform.pii.rekeyed',
          entity: { type: 'platform.pii', id: ctx.organizationId },
          data: { rekeyed: result.rekeyed, remaining: result.remaining },
        });
      }
      return result;
    },
  }),
};
