// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import type { Actor, EventTransport, PiiCipher, PluginDefinition } from 'counterbook';
import { examplestanPack } from '@counterbook-examples/country-pack-example';
import { dummyCore } from '@counterbook-examples/dummy-core';
import {
  eventsAgency,
  eventsAgencyApprovables,
} from '@counterbook-examples/industry-plugin-example';
import type { WelcomeMailer } from '@counterbook-examples/industry-plugin-example';
import { accounting, accountingApprovables } from 'counterbook/accounting';
import { budget, budgetApprovables } from 'counterbook/budget';
import { inventory, inventoryApprovables } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { procurement, procurementApprovables } from 'counterbook/procurement';
import { aesGcmCipher, platform } from 'counterbook/platform';
import type { IdentityProvider } from 'counterbook/platform';
import { allowAllAuthorizer, testAuthorizer } from 'counterbook/test-utils';
import { exampleAuditTrail } from './audit.js';

export const HOLD_BOOKING_INVOICES_ABOVE = 1_000_000n;

export interface HostOptions {
  readonly mailer?: WelcomeMailer;
  /** Decides each permission check; everything is allowed without it. */
  readonly authorize?: (permission: string, actor: Actor) => boolean;
  /** Forwards every event after commit (the events agency contributes it). */
  readonly transport?: EventTransport;
}

export function hostPlugins(options: HostOptions = {}) {
  return [
    dummyCore(),
    ledger(),
    party(),
    item(),
    accounting(),
    budget(),
    inventory(),
    procurement(),
    eventsAgency({
      holdInvoicesAbove: HOLD_BOOKING_INVOICES_ABOVE,
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    }),
    examplestanPack(),
    exampleAuditTrail(),
    options.authorize ? testAuthorizer(options.authorize) : allowAllAuthorizer(),
  ] as const satisfies readonly PluginDefinition[];
}

/**
 * A demo key ring for the example app only. A real host reads 32 random bytes per key from its
 * secrets store and never commits them (see docs/guides/pii-encryption.md).
 */
export function demoPiiCipher(): PiiCipher {
  const demoKey = (label: string) =>
    createHash('sha256').update(`counterbook host-app demo key: ${label}`).digest();
  return aesGcmCipher({
    keys: { 'demo-k1': demoKey('k1') },
    current: 'demo-k1',
    search: { keys: { 'demo-s1': demoKey('s1') }, current: 'demo-s1' },
  });
}

/** Every document family the example host puts under platform's approval rules. */
export const hostApprovables = [
  accountingApprovables,
  budgetApprovables,
  inventoryApprovables,
  procurementApprovables,
  eventsAgencyApprovables,
];

/**
 * The same plugins with real access control: platform decides every call, and the
 * country pack declares Examplestan branches as scopes and as a dimension. Personal data is
 * encrypted, and every document family can be put under approval rules.
 */
export function hostPluginsWithPlatform(
  identity: IdentityProvider,
  options: Omit<HostOptions, 'authorize'> = {},
) {
  return [
    platform({
      identity,
      pii: { cipher: demoPiiCipher() },
      approvals: { documents: hostApprovables },
    }),
    dummyCore(),
    ledger(),
    party(),
    item(),
    accounting(),
    budget(),
    inventory(),
    procurement(),
    eventsAgency({
      holdInvoicesAbove: HOLD_BOOKING_INVOICES_ABOVE,
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    }),
    examplestanPack({ branches: true }),
    exampleAuditTrail(),
  ] as const satisfies readonly PluginDefinition[];
}
