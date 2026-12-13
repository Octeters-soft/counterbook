// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { AnySchema, ServiceContext } from '@counterbook/core';
import { bigintAmount } from '@counterbook/core/money';
import { z } from 'zod';

const ASSET = /^[A-Za-z0-9_:.-]{1,64}\/(\d|1[0-8])$/;
const SEGMENT =
  /^(?:[a-z0-9_-]+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const BOOK = /^[a-z][a-z0-9_-]{0,62}$/;

export function isAsset(value: string): boolean {
  return ASSET.test(value);
}

export function assetPrecision(asset: string): number {
  return Number(asset.slice(asset.lastIndexOf('/') + 1));
}

export function isAddress(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  return value.split(':').every((s) => SEGMENT.test(s));
}

export function matchesPattern(pattern: string, address: string): boolean {
  const p = pattern.split(':');
  const a = address.split(':');
  for (let i = 0; i < p.length; i++) {
    const seg = p[i];
    if (seg === '**') return i <= a.length;
    if (i >= a.length) return false;
    if (seg !== '*' && seg !== a[i]) return false;
  }
  return p.length === a.length;
}

export const LedgerUnbalanced = defineError<{ asset: string; sum: string }>('LEDGER_UNBALANCED', {
  status: 422,
  message: 'The entries for {asset} do not balance: they sum to {sum} instead of 0.',
});
export const LedgerInvalidAsset = defineError<{ asset: string }>('LEDGER_INVALID_ASSET', {
  status: 422,
  message: '{asset} is not a valid asset code.',
});
export const LedgerInvalidAccount = defineError<{ account: string }>('LEDGER_INVALID_ACCOUNT', {
  status: 422,
  message: '{account} is not a valid account address.',
});
export const LedgerBookUnknown = defineError<{ book: string }>('LEDGER_BOOK_UNKNOWN', {
  status: 422,
  message: 'The ledger book {book} does not exist.',
});
export const LedgerReferenceReused = defineError<{ book: string; reference: string }>(
  'LEDGER_REFERENCE_REUSED',
  { status: 409, message: 'The reference {reference} has already been used in book {book}.' },
);
export const LedgerBoundsExceeded = defineError<{
  book: string;
  account: string;
  asset: string;
  bound: 'min' | 'max';
  limit: string;
  resulting: string;
}>('LEDGER_BOUNDS_EXCEEDED', {
  status: 422,
  message: (p) =>
    `This would leave account ${p.account} in book ${p.book} at ${p.resulting} ${p.asset}, ${p.bound === 'min' ? 'below its minimum' : 'above its maximum'} of ${p.limit}.`,
});
export const LedgerAlreadyReversed = defineError<{ transactionId: string }>(
  'LEDGER_ALREADY_REVERSED',
  { status: 409, message: 'Transaction {transactionId} has already been reversed.' },
);
export const LedgerHoldNotPending = defineError<{ holdId: string; status: string }>(
  'LEDGER_HOLD_NOT_PENDING',
  { status: 409, message: 'Hold {holdId} is {status}, not pending, so it cannot be changed.' },
);
export const LedgerHoldExceeded = defineError<{ holdId: string; asset: string; remaining: string }>(
  'LEDGER_HOLD_EXCEEDED',
  {
    status: 422,
    message:
      'The amount of {asset} asked of hold {holdId} is more than the {remaining} left on it.',
  },
);
export const LedgerHoldExpired = defineError<{ holdId: string }>('LEDGER_HOLD_EXPIRED', {
  status: 409,
  message: 'Hold {holdId} has expired.',
});
export const LedgerMetadataInvalid = defineError<{ target: string; issues: string[] }>(
  'LEDGER_METADATA_INVALID',
  { status: 422, message: 'The field {target} is invalid: {issues}.' },
);

export interface Bounds {
  readonly min?: bigint | undefined;
  readonly max?: bigint | undefined;
}

export interface LedgerBook {
  readonly id: string;
  readonly description?: string;
  readonly hashChain?: boolean;
  readonly rollupDimensions?: readonly string[];
  readonly metadata?: {
    readonly transaction?: AnySchema;
    readonly posting?: AnySchema;
    readonly account?: AnySchema;
  };
}

export interface AccountRule {
  readonly book: string;
  readonly pattern: string;
  readonly asset?: string;
  readonly bounds: Bounds;
}

export type ProposalKind = 'post' | 'reverse' | 'hold' | 'commitHold' | 'voidHold' | 'expireHold';

export interface ProposedEntry {
  readonly account: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface Proposal {
  readonly kind: ProposalKind;
  readonly book: string;
  readonly reference: string;
  readonly effectiveDate: string;
  readonly posted: readonly ProposedEntry[];
  readonly pending: readonly ProposedEntry[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly holdId?: string | undefined;
  readonly reversalOfId?: string | undefined;
}

export interface PostingGuard {
  readonly id: string;
  readonly books?: readonly string[];
  check(ctx: ServiceContext, proposal: Proposal): Promise<void>;
}

/**
 * Supplies "today" for an organization when a caller leaves a date out (a reversal without a
 * date, a hold release). The last contribution wins; with none, the ledger uses the UTC date.
 */
export interface LedgerClock {
  readonly id: string;
  today(ctx: ServiceContext): Promise<string>;
}

export const clockPoint = extensionPoint<LedgerClock>('ledger.clock', { cardinality: 'many' });
export const booksPoint = extensionPoint<LedgerBook>('ledger.books', { cardinality: 'many' });
export const accountRulesPoint = extensionPoint<AccountRule>('ledger.accountRules', {
  cardinality: 'many',
});
export const postingGuardsPoint = extensionPoint<PostingGuard>('ledger.postingGuards', {
  cardinality: 'many',
});

const amountString = z.string().regex(/^-?\d+$/);
const wireEntry = z.object({ account: z.string(), asset: z.string(), amount: amountString });

export const transactionPosted = defineEvent({
  type: 'ledger.transaction.posted',
  version: 1,
  schema: z.object({
    transactionId: z.string(),
    book: z.string(),
    reference: z.string(),
    effectiveDate: z.string(),
    holdId: z.string().nullable(),
    reversalOfId: z.string().nullable(),
    entries: z.array(wireEntry),
  }),
});

export const transactionReversed = defineEvent({
  type: 'ledger.transaction.reversed',
  version: 1,
  schema: z.object({ transactionId: z.string(), reversalId: z.string(), book: z.string() }),
});

export const holdCreated = defineEvent({
  type: 'ledger.hold.created',
  version: 1,
  schema: z.object({
    holdId: z.string(),
    book: z.string(),
    reference: z.string(),
    entries: z.array(wireEntry),
  }),
});

export const holdCommitted = defineEvent({
  type: 'ledger.hold.committed',
  version: 1,
  schema: z.object({
    holdId: z.string(),
    transactionId: z.string(),
    book: z.string(),
    complete: z.boolean(),
  }),
});

export const holdVoided = defineEvent({
  type: 'ledger.hold.voided',
  version: 1,
  schema: z.object({ holdId: z.string(), book: z.string(), expired: z.boolean() }),
});

export const balanceThresholdCrossed = defineEvent({
  type: 'ledger.balance.thresholdCrossed',
  version: 1,
  schema: z.object({
    monitorId: z.string(),
    book: z.string(),
    account: z.string(),
    asset: z.string(),
    part: z.enum(['posted', 'available']),
    operator: z.enum(['gte', 'lte']),
    threshold: amountString,
    balance: amountString,
  }),
});

export const ledgerEvents = {
  transactionPosted,
  transactionReversed,
  holdCreated,
  holdCommitted,
  holdVoided,
  balanceThresholdCrossed,
};

export const Book = z.string().regex(BOOK);
export const Asset = z.string().refine(isAsset, 'Expected an asset like USD/2');
export const Address = z.string().refine(isAddress, 'Expected an account address like a:b:c');
export const EffectiveDate = z.iso.date();
export const Reference = z.string().min(1).max(255);
export const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
export const Metadata = z.record(z.string(), z.unknown());

export const EntryInput = z.object({
  account: Address,
  asset: Asset,
  amount: bigintAmount(),
  dimensions: Dimensions.optional(),
  metadata: Metadata.optional(),
});

export const EntryOutput = z.object({
  account: z.string(),
  asset: z.string(),
  amount: z.bigint(),
  dimensions: z.record(z.string(), z.string()),
  metadata: Metadata,
});

export const TransactionOutput = z.object({
  id: z.string(),
  book: z.string(),
  reference: z.string(),
  effectiveDate: z.string(),
  metadata: Metadata,
  reversalOfId: z.string().nullable(),
  reversedById: z.string().nullable(),
  holdId: z.string().nullable(),
  hash: z.string().nullable(),
  createdAt: z.date(),
  entries: z.array(EntryOutput),
});
export type TransactionOutput = z.output<typeof TransactionOutput>;

export const HoldOutput = z.object({
  id: z.string(),
  book: z.string(),
  reference: z.string(),
  effectiveDate: z.string(),
  expiresAt: z.date().nullable(),
  status: z.enum(['pending', 'committed', 'voided', 'expired']),
  metadata: Metadata,
  createdAt: z.date(),
  entries: z.array(EntryOutput.extend({ remaining: z.bigint() })),
});
export type HoldOutput = z.output<typeof HoldOutput>;

export const BalanceOutput = z.object({
  book: z.string(),
  account: z.string(),
  asset: z.string(),
  posted: z.bigint(),
  pendingIn: z.bigint(),
  pendingOut: z.bigint(),
  available: z.bigint(),
});
export type BalanceOutput = z.output<typeof BalanceOutput>;

export const BoundsInput = z
  .object({ min: bigintAmount().optional(), max: bigintAmount().optional() })
  .nullable();
