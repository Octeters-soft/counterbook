// SPDX-License-Identifier: MIT
import { MAX_AMOUNT } from '@counterbook/core/money';
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { AnySchema, ServiceContext } from '@counterbook/core';
import { z } from 'zod';

export const PartyNotFound = defineError<{ partyId: string }>('PARTY_NOT_FOUND', {
  status: 404,
  message: 'Party {partyId} was not found.',
});
export const PartyVersionConflict = defineError<{ partyId: string; expected: number }>(
  'PARTY_VERSION_CONFLICT',
  {
    status: 409,
    message: 'Party {partyId} has changed since version {expected}. Reload it and try again.',
  },
);
export const PartyRoleUnknown = defineError<{ role: string }>('PARTY_ROLE_UNKNOWN', {
  status: 422,
  message: 'The party role {role} is not registered.',
});
export const PartyRoleTermsInvalid = defineError<{ role: string; issues: string[] }>(
  'PARTY_ROLE_TERMS_INVALID',
  { status: 422, message: 'The terms for the role {role} are invalid: {issues}.' },
);
export const PartyRoleInUse = defineError<{ partyId: string; role: string }>('PARTY_ROLE_IN_USE', {
  status: 409,
  message:
    'Party {partyId} cannot lose the role {role} because records still refer to it in that role.',
});
export const PartyReferenced = defineError<{ partyId: string }>('PARTY_REFERENCED', {
  status: 409,
  message: 'Party {partyId} cannot be deleted because other records refer to it.',
});
export const PartyIdentifierTypeUnknown = defineError<{ type: string }>(
  'PARTY_IDENTIFIER_TYPE_UNKNOWN',
  { status: 422, message: 'The identifier type {type} is not registered.' },
);
export const PartyIdentifierInvalid = defineError<{ type: string; reason: string }>(
  'PARTY_IDENTIFIER_INVALID',
  { status: 422, message: 'The {type} identifier is invalid: {reason}.' },
);
export const PartyIdentifierDuplicate = defineError<{ type: string }>(
  'PARTY_IDENTIFIER_DUPLICATE',
  { status: 409, message: 'Another party already has this {type} identifier.' },
);
export const PartyPayoutTypeUnknown = defineError<{ type: string }>('PARTY_PAYOUT_TYPE_UNKNOWN', {
  status: 422,
  message: 'The payout method type {type} is not registered.',
});
export const PartyPayoutInvalid = defineError<{ type: string; issues: string[] }>(
  'PARTY_PAYOUT_INVALID',
  { status: 422, message: 'The {type} payout details are invalid: {issues}.' },
);
export const PartyBlocked = defineError<{ partyId: string }>('PARTY_BLOCKED', {
  status: 422,
  message: 'Party {partyId} is blocked and cannot be used.',
});
export const PartyErased = defineError<{ partyId: string }>('PARTY_ERASED', {
  status: 409,
  message: 'Party {partyId} has been erased and cannot be changed or used again.',
});

export type PartyKind = 'person' | 'organization';
export type PartyStatus = 'active' | 'inactive' | 'blocked';

export interface PartyRoleType {
  readonly id: string;
  readonly terms: AnySchema;
  readonly description?: string;
}

export interface IdentifierType {
  readonly id: string;
  readonly country?: string;
  readonly description?: string;
  readonly unique?: boolean;
  readonly personal?: boolean;
  normalize?(value: string): string;
  validate?(value: string): string | undefined;
}

export interface PayoutMethodType {
  readonly id: string;
  readonly details: AnySchema;
  mask(details: unknown): string;
}

export type PartyAction =
  | 'create'
  | 'update'
  | 'setStatus'
  | 'addRole'
  | 'updateRole'
  | 'removeRole'
  | 'addContact'
  | 'updateContact'
  | 'removeContact'
  | 'addAddress'
  | 'removeAddress'
  | 'addTaxIdentifier'
  | 'removeTaxIdentifier'
  | 'addPayoutMethod'
  | 'deactivatePayoutMethod'
  | 'delete';

export interface PartySnapshot {
  readonly id: string;
  readonly kind: PartyKind;
  readonly code: string | null;
  readonly displayName: string;
  readonly status: PartyStatus;
  readonly roles: readonly { role: string; terms: unknown; active: boolean }[];
  readonly taxIdentifierTypes: readonly string[];
  readonly payoutMethodTypes: readonly string[];
  readonly addressCountries: readonly string[];
}

export interface PartyValidator {
  readonly id: string;
  check(ctx: ServiceContext, change: { action: PartyAction; party: PartySnapshot }): Promise<void>;
}

export interface PartyReferenceCheck {
  readonly id: string;
  isReferenced(ctx: ServiceContext, partyId: string, role?: string): Promise<boolean>;
}

export const rolesPoint = extensionPoint<PartyRoleType>('party.roles', { cardinality: 'many' });
export const identifierTypesPoint = extensionPoint<IdentifierType>('party.identifierTypes', {
  cardinality: 'many',
});
export const payoutMethodTypesPoint = extensionPoint<PayoutMethodType>('party.payoutMethodTypes', {
  cardinality: 'many',
});
export const validatorsPoint = extensionPoint<PartyValidator>('party.validators', {
  cardinality: 'many',
});
export const referenceChecksPoint = extensionPoint<PartyReferenceCheck>('party.referenceChecks', {
  cardinality: 'many',
});

const MinorUnits = z
  .string()
  .max(19, 'a non-negative integer in minor units')
  .regex(/^\d+$/, 'a non-negative integer in minor units')
  .refine((v) => BigInt(v) <= MAX_AMOUNT, 'Amount is too large');
const Days = z.number().int().min(0).max(3650);

export const builtInRoles: readonly PartyRoleType[] = [
  {
    id: 'customer',
    description: 'Buys from the organization (receivables)',
    terms: z
      .object({
        paymentTermsDays: Days.default(0),
        creditLimit: MinorUnits.optional(),
        priceListId: z.string().optional(),
      })
      .strict(),
  },
  {
    id: 'supplier',
    description: 'Sells to the organization (payables)',
    terms: z.object({ paymentTermsDays: Days.default(0), leadTimeDays: Days.optional() }).strict(),
  },
  {
    id: 'employee',
    description: 'Receives payments as an employee (payee)',
    terms: z.object({ employeeNumber: z.string().max(64).optional() }).strict(),
  },
  {
    id: 'bank',
    description: 'A bank or financial institution',
    terms: z
      .object({ swiftBic: z.string().max(11).optional(), branch: z.string().max(200).optional() })
      .strict(),
  },
];

const partyChanged = z.object({ partyId: z.string(), fields: z.array(z.string()) });
export const partyCreated = defineEvent({
  type: 'party.party.created',
  version: 1,
  schema: z.object({
    partyId: z.string(),
    kind: z.enum(['person', 'organization']),
    roles: z.array(z.string()),
  }),
});
export const partyUpdated = defineEvent({
  type: 'party.party.updated',
  version: 1,
  schema: partyChanged,
});
export const partyStatusChanged = defineEvent({
  type: 'party.party.statusChanged',
  version: 1,
  schema: z.object({ partyId: z.string(), status: z.enum(['active', 'inactive', 'blocked']) }),
});
export const partyRoleAdded = defineEvent({
  type: 'party.role.added',
  version: 1,
  schema: z.object({ partyId: z.string(), role: z.string() }),
});
export const partyRoleRemoved = defineEvent({
  type: 'party.role.removed',
  version: 1,
  schema: z.object({ partyId: z.string(), role: z.string() }),
});
export const partyDeleted = defineEvent({
  type: 'party.party.deleted',
  version: 1,
  schema: z.object({ partyId: z.string() }),
});

export const partyErased = defineEvent({
  type: 'party.party.erased',
  version: 1,
  // The number of redacted values; never the values or the reason.
  schema: z.object({ partyId: z.string(), fields: z.number().int() }),
});

export const partyEvents = {
  partyCreated,
  partyUpdated,
  partyStatusChanged,
  partyRoleAdded,
  partyRoleRemoved,
  partyDeleted,
  partyErased,
};
