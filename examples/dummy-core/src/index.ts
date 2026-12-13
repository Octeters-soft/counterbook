// SPDX-License-Identifier: MIT
import {
  Conflict,
  defineError,
  defineEvent,
  definePlugin,
  defineService,
  extensionPoint,
  pluginRef,
  readExtensionPii,
  storeExtensionPii,
  uuidv7,
} from 'counterbook';
import { and, eq, sql } from 'drizzle-orm';
import type { ServiceContext } from 'counterbook';
import { z } from 'zod';
import { contact } from './schema.js';
import { dummyEndpoints } from './endpoints.js';

export { contact, cbDummy } from './schema.js';

export interface ContactValidator {
  validate(input: {
    name: string;
    email?: string | undefined;
    customFields: Record<string, unknown>;
  }): string[];
}

export const contactValidators = extensionPoint<ContactValidator>('dummy.contactValidators', {
  cardinality: 'many',
});

export const ContactNotFound = defineError<{ id: string }>('DUMMY_CONTACT_NOT_FOUND', {
  status: 404,
  message: 'Contact {id} was not found.',
});

export const ContactInvalid = defineError<{ problems: string[] }>('DUMMY_CONTACT_INVALID', {
  status: 422,
  message: 'The contact is not valid: {problems}.',
});

// Events carry no personal data: version 2 dropped the name.
export const contactCreated = defineEvent({
  type: 'dummy.contact.created',
  version: 2,
  schema: z.object({ id: z.string() }),
});

const SUBJECT = 'dummy.contact';

export const Contact = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const services = {
  createContact: defineService({
    input: z.object({
      id: z.uuid().optional(),
      name: z.string().min(1),
      email: z.email().optional(),
      customFields: z.unknown().optional(),
    }),
    output: Contact,
    permission: 'dummy.contact.create',
    kind: 'mutation',
    async handler(input, ctx) {
      const { customFields, pii } = ctx.extensionFields.parse(
        'dummy.contact',
        input.customFields ?? {},
      );
      const problems = ctx.extensions(contactValidators).flatMap((v) =>
        v.validate({
          name: input.name,
          email: input.email,
          customFields: (input.customFields ?? {}) as Record<string, unknown>,
        }),
      );
      if (problems.length) throw new ContactInvalid({ problems });
      if (input.id) {
        // A retry with the same id and content returns the contact.
        const [done] = await ctx.tx.select().from(contact).where(eq(contact.id, input.id));
        if (done) {
          const same =
            done.organizationId === ctx.organizationId &&
            done.name === input.name &&
            done.email === (input.email ?? null);
          if (!same) throw new Conflict({ reason: 'contact id' });
          return {
            id: done.id,
            name: done.name,
            email: done.email,
            customFields: await readExtensionPii(ctx, done.customFields, done.customFieldsPrivate),
          };
        }
      }
      const id = input.id ?? uuidv7();
      const customFieldsPrivate = await storeExtensionPii(ctx, {
        subjectType: SUBJECT,
        subjectId: id,
        fieldPrefix: 'dummy.customFields',
        values: pii,
      });
      const row = {
        id,
        organizationId: ctx.organizationId,
        name: input.name,
        email: input.email ?? null,
        customFields,
        customFieldsPrivate,
      };
      await ctx.tx.insert(contact).values(row);
      await ctx.emit(contactCreated, { id });
      await ctx.audit({ action: 'dummy.contact.created', entity: { type: SUBJECT, id } });
      return {
        id,
        name: row.name,
        email: row.email,
        customFields: await readExtensionPii(ctx, customFields, customFieldsPrivate),
      };
    },
  }),
  getContact: defineService({
    input: z.object({ id: z.string() }),
    output: Contact.nullable(),
    permission: 'dummy.contact.read',
    kind: 'query',
    async handler(input, ctx) {
      const row = await load(ctx, input.id);
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        email: row.email,
        customFields: await readExtensionPii(ctx, row.customFields, row.customFieldsPrivate),
      };
    },
  }),
  /**
   * Erases a contact's personal data: the `pii` extension fields through core, and
   * the name and email, which this dummy keeps in plain columns, by overwriting them.
   */
  eraseContact: defineService({
    input: z.object({ id: z.string(), reason: z.string().trim().min(1).max(500) }),
    output: Contact,
    permission: 'dummy.contact.erase',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await load(ctx, input.id);
      if (!row) throw new ContactNotFound({ id: input.id });
      if (row.erasedAt === null) {
        const fields = await ctx.pii.eraseSubject(SUBJECT, row.id, { reason: input.reason });
        await ctx.tx
          .update(contact)
          .set({
            name: 'Erased contact',
            email: null,
            customFieldsPrivate: {},
            erasedAt: sql`now()`,
          })
          .where(eq(contact.id, row.id));
        await ctx.audit({
          action: 'dummy.contact.erased',
          entity: { type: SUBJECT, id: row.id },
          data: { reason: input.reason, fields },
        });
      }
      return { id: row.id, name: 'Erased contact', email: null, customFields: row.customFields };
    },
  }),
};

async function load(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(contact)
    .where(and(eq(contact.id, id), eq(contact.organizationId, ctx.organizationId)));
  return row;
}

export type DummyServices = typeof services;

export const dummyRef = pluginRef<'dummy', DummyServices>('dummy');

export const dummyMigrations = new URL('../migrations/', import.meta.url);

export function dummyCore() {
  return definePlugin({
    id: 'dummy',
    version: '0.1.0',
    schema: { contact },
    migrations: { folder: dummyMigrations },
    services,
    events: { contactCreated },
    extensions: { contactValidators },
    extensibleEntities: [{ name: 'contact', pii: true }],
    endpoints: dummyEndpoints,
    permissions: [
      { id: 'dummy.contact.create' },
      { id: 'dummy.contact.read' },
      { id: 'dummy.contact.erase' },
    ],
  });
}
