// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query, uuidv7, ValidationFailed } from 'counterbook';
import type { EmittedEvent } from 'counterbook';
import { ContactInvalid } from '@counterbook-examples/dummy-core';
import {
  booking as bookingTable,
  EmailRequired,
} from '@counterbook-examples/industry-plugin-example';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { hostPlugins } from '../src/plugins.js';

const mailed: EmittedEvent<{ id: string }>[] = [];
const plugins = hostPlugins({
  mailer: {
    send: (e) => {
      mailed.push(e);
      return Promise.resolve();
    },
  },
});
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: {
      basePath: '/api',
      resolveCallContext: (req) => {
        const organizationId = req.headers.get('x-org');
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId: 'http' }, organizationId } : null,
        );
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  mailed.length = 0;
});

describe('install and migrate', () => {
  it('composes plugins in dependency order', () => {
    expect(t.core.plugins.map((p) => p.id)).toEqual([
      'dummy',
      'host-audit',
      'item',
      'ledger',
      'party',
      'accounting',
      'budget',
      'inventory',
      'events-agency',
      'procurement',
      'examplestan-pack',
      'test-authorizer',
    ]);
  });

  it('applied every plugin migration, each recorded once', async () => {
    const status = await t.core.migrationStatus();
    expect(status.pending).toEqual([]);
    expect(status.applied.map((m) => m.plugin)).toEqual([
      'core',
      'core',
      'dummy',
      'dummy',
      'host-audit',
      'item',
      'ledger',
      'ledger',
      'party',
      'accounting',
      'accounting',
      'budget',
      'budget',
      'inventory',
      'inventory',
      'events-agency',
      'events-agency',
      'events-agency',
      'events-agency',
      'procurement',
      'procurement',
    ]);
  });

  it('references the dummy core, party and accounting tables by real foreign keys', async () => {
    const rows = await query<{ def: string }>(
      t.db,
      sql`SELECT pg_get_constraintdef(c.oid) AS def
            FROM pg_constraint c
            JOIN pg_class r ON r.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE n.nspname = 'events_agency' AND r.relname = 'booking' AND c.contype = 'f'`,
    );
    expect(rows.map((r) => r.def).sort()).toEqual([
      'FOREIGN KEY (contact_id) REFERENCES cb_dummy.contact(id)',
      'FOREIGN KEY (invoice_id) REFERENCES cb_accounting.invoice(id)',
      'FOREIGN KEY (party_id) REFERENCES cb_party.party(id)',
    ]);
  });
});

describe('hooks, listeners, extension fields and contributions', () => {
  it('runs the industry before hook (veto) on core services', async () => {
    await expect(
      t.core.api.dummy.createContact({ name: 'No Mail' }, testCallContext()),
    ).rejects.toSatisfy(EmailRequired.is);
  });

  it('runs both plugins’ validators through the core extension point', async () => {
    const ctx = testCallContext();
    await expect(
      t.core.api.dummy.createContact({ name: 'A', email: 'a@example.com' }, ctx),
    ).rejects.toSatisfy(
      (e) => ContactInvalid.is(e) && e.params.problems.includes('events-agency.name_too_short'),
    );
    await expect(
      t.core.api.dummy.createContact(
        {
          name: 'Southerner',
          email: 's@example.com',
          customFields: { 'examplestan-pack': { region: 'south' } },
        },
        ctx,
      ),
    ).rejects.toSatisfy(
      (e) => ContactInvalid.is(e) && e.params.problems.includes('examplestan.national_id_required'),
    );
  });

  it('stores extension fields namespaced by plugin, keeps PII out of the row, rejects bad values', async () => {
    const ctx = testCallContext();
    const contact = await t.core.api.dummy.createContact(
      {
        name: 'Ada',
        email: 'ada@example.com',
        customFields: {
          'events-agency': { preferredVenue: 'Harbour Hall' },
          'examplestan-pack': { region: 'south', nationalId: 'EX-123456' },
        },
      },
      ctx,
    );
    expect(contact.customFields).toEqual({
      'events-agency': { preferredVenue: 'Harbour Hall' },
      'examplestan-pack': { region: 'south', nationalId: 'EX-123456' },
    });
    // The national id lives in the PII store; the contact row keeps only a ref.
    const [row] = await query<{
      custom_fields: unknown;
      custom_fields_private: Record<string, Record<string, string>>;
    }>(
      t.db,
      sql`SELECT custom_fields, custom_fields_private FROM cb_dummy.contact WHERE id = ${contact.id}`,
    );
    expect(row?.custom_fields).toEqual({
      'events-agency': { preferredVenue: 'Harbour Hall' },
      'examplestan-pack': { region: 'south' },
    });
    expect(row?.custom_fields_private['examplestan-pack']?.nationalId).toEqual(expect.any(String));
    await expect(
      t.core.api.dummy.createContact(
        {
          name: 'Bob',
          email: 'bob@example.com',
          customFields: { 'examplestan-pack': { nationalId: '123' } },
        },
        ctx,
      ),
    ).rejects.toSatisfy(ValidationFailed.is);
  });

  it('emits outbox events, runs the sync listener in the transaction and the async one after commit', async () => {
    const ctx = testCallContext();
    const contact = await t.core.api.dummy.createContact(
      { name: 'Grace', email: 'grace@example.com' },
      ctx,
    );
    await expect(
      t.core.api['events-agency'].hasProfile({ contactId: contact.id }, ctx),
    ).resolves.toBe(true);
    const events = await query<{ type: string }>(
      t.db,
      sql`SELECT type FROM cb_core.event_log WHERE organization_id = ${ctx.organizationId}`,
    );
    expect(events.map((e) => e.type)).toEqual(['dummy.contact.created']);
    expect(mailed.filter((e) => e.organizationId === ctx.organizationId)).toHaveLength(0);
    await t.core.events.drain({ waitForHorizonMs: 10_000 });
    const mine = mailed.filter((e) => e.organizationId === ctx.organizationId);
    expect(mine.map((e) => e.payload)).toEqual([{ id: contact.id }]);
  });

  it('creates bookings through an internal call to the core, and the database enforces the FK', async () => {
    const ctx = testCallContext();
    const contact = await t.core.api.dummy.createContact(
      { name: 'Linus', email: 'l@example.com' },
      ctx,
    );
    const client = await t.core.api.party.create(
      { kind: 'person', displayName: 'Linus', roles: [{ role: 'customer' }] },
      ctx,
    );
    const booking = await t.core.api['events-agency'].createBooking(
      { contactId: contact.id, partyId: client.id, title: 'Gala' },
      ctx,
    );
    await expect(
      t.core.api['events-agency'].listBookings({ contactId: contact.id }, ctx),
    ).resolves.toEqual([booking]);

    await expect(
      t.db.insert(bookingTable).values({
        id: uuidv7(),
        organizationId: 'x',
        contactId: uuidv7(),
        partyId: client.id,
        title: 'orphan',
      }),
    ).rejects.toSatisfy((e) => (e as { cause?: { code?: string } }).cause?.code === '23503');
  });

  it('serves the plugins over HTTP', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = { 'x-org': organizationId },
    ) =>
      t.core.handler(
        new Request(`http://localhost/api${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
      );
    const created = await post('/contacts', { name: 'Http', email: 'http@example.com' });
    expect(created.status).toBe(200);
    const contact = (await created.json()) as { id: string };
    const client = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Http Ltd',
      roles: [{ role: 'customer' }],
    });
    expect(client.status).toBe(200);
    const booked = await post('/events-agency/bookings', {
      contactId: contact.id,
      partyId: ((await client.json()) as { id: string }).id,
      title: 'Launch',
    });
    expect(booked.status).toBe(200);
    const vetoed = await post('/contacts', { name: 'No Mail' });
    expect(vetoed.status).toBe(422);
    expect(await vetoed.json()).toMatchObject({ code: 'EVENTS_AGENCY_EMAIL_REQUIRED' });
    expect((await post('/contacts', { name: 'x', email: 'x@example.com' }, {})).status).toBe(401);
  });
});
