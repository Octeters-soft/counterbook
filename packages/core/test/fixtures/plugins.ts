// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  contribute,
  defineEvent,
  defineListener,
  definePlugin,
  defineService,
  extensionField,
  extensionPoint,
  pluginRef,
  query,
  uuidv7,
} from '@counterbook/core';
import type { EmittedEvent, ServiceDefinition } from '@counterbook/core';
import { bigintAmount } from '../../src/money.js';

export interface TitleFormatter {
  format(title: string): string;
}

export const titleFormatters = extensionPoint<TitleFormatter>('notes.titleFormatters', {
  cardinality: 'many',
});

export const noteCreated = defineEvent({
  type: 'notes.note.created',
  version: 1,
  schema: z.object({ id: z.string(), title: z.string(), amount: z.bigint() }),
});

const Note = z.object({
  id: z.string(),
  title: z.string(),
  amount: z.bigint(),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
});

export const trace: string[] = [];
export const failures: { create: unknown[] } = { create: [] };

const notesServices = {
  create: defineService({
    input: z.object({
      title: z.string().min(1),
      amount: bigintAmount().optional(),
      customFields: z.unknown().optional(),
      fail: z.boolean().optional(),
      skipAwait: z.boolean().optional(),
    }),
    output: Note,
    permission: 'notes.note.create',
    kind: 'mutation',
    async handler(input, ctx) {
      trace.push('handler:notes.create');
      const injected = failures.create.shift();
      if (injected) throw injected as Error;
      let title = input.title;
      for (const f of ctx.extensions(titleFormatters)) title = f.format(title);
      const { customFields } = ctx.extensionFields.parse('notes.note', input.customFields ?? {});
      const id = uuidv7();
      const amount = input.amount ?? 0n;
      await ctx.tx.execute(
        sql`INSERT INTO oc_notes.note (id, organization_id, title, amount, custom_fields)
            VALUES (${id}, ${ctx.organizationId}, ${title}, ${amount.toString()}, ${JSON.stringify(customFields)}::jsonb)`,
      );
      if (input.skipAwait) {
        void ctx.emit(noteCreated, { id, title, amount });
      } else {
        await ctx.emit(noteCreated, { id, title, amount });
      }
      if (input.fail) throw new Error('boom after insert');
      return { id, title, amount, customFields };
    },
  }),
  get: defineService({
    input: z.object({ id: z.string() }),
    output: Note.nullable(),
    permission: 'notes.note.read',
    kind: 'query',
    async handler(input, ctx) {
      const [row] = await query<{
        id: string;
        title: string;
        amount: string;
        customFields: Record<string, Record<string, unknown>>;
      }>(
        ctx.tx,
        sql`SELECT id, title, amount::text AS amount, custom_fields AS "customFields" FROM oc_notes.note WHERE id = ${input.id} AND organization_id = ${ctx.organizationId}`,
      );
      return row ? { ...row, amount: BigInt(row.amount) } : null;
    },
  }),
  count: defineService({
    input: z.object({}),
    output: z.number(),
    permission: 'notes.note.read',
    kind: 'query',
    async handler(_input, ctx) {
      const [row] = await query<{ n: number }>(
        ctx.tx,
        sql`SELECT count(*)::int AS n FROM oc_notes.note WHERE organization_id = ${ctx.organizationId}`,
      );
      return row?.n ?? 0;
    },
  }),
  recurse: defineService({
    input: z.object({ times: z.number().int() }),
    output: z.number(),
    permission: 'notes.note.read',
    kind: 'query',
    async handler(input, ctx): Promise<number> {
      if (input.times <= 0) return ctx.depth;
      return ctx.plugin(notesRef).recurse({ times: input.times - 1 });
    },
  }),
  callTags: defineService({
    input: z.object({}),
    output: z.string(),
    permission: 'notes.note.read',
    kind: 'query',
    async handler(_input, ctx) {
      return ctx.plugin(tagsRef).createViaNotes({ title: 'nope' });
    },
  }),
  organizationSetting: defineService({
    input: z.object({}),
    output: z.string(),
    permission: 'notes.note.read',
    kind: 'query',
    async handler(_input, ctx) {
      const [row] = await query<{ org: string }>(
        ctx.tx,
        sql`SELECT current_setting('oc.organization_id', true) AS org`,
      );
      return row?.org ?? '';
    },
  }),
  ping: defineService({
    input: z.object({}),
    output: z.literal('pong'),
    permission: 'notes.ping',
    kind: 'query',
    scope: 'global',
    handler: () => Promise.resolve('pong' as const),
  }),
};

export const notesRef = pluginRef<'notes', typeof notesServices>('notes');
const tagsRef = pluginRef<
  'tags',
  { createViaNotes: ServiceDefinition<z.ZodObject<{ title: z.ZodString }>, z.ZodString> }
>('tags');

export const notesMigrations = new URL('./notes-migrations/', import.meta.url);

export function notesPlugin() {
  return definePlugin({
    id: 'notes',
    version: '0.1.0',
    migrations: { folder: notesMigrations },
    services: notesServices,
    events: { noteCreated },
    extensions: { titleFormatters },
    extensibleEntities: [{ name: 'note', pii: true }],
    endpoints: [
      { method: 'POST', path: '/notes', service: 'create' },
      { method: 'GET', path: '/notes/:id', service: 'get' },
    ],
  });
}

export const delivered: EmittedEvent[] = [];
export const asyncControl = { failTimes: 0, alwaysFail: false };

export function tagsPlugin() {
  return definePlugin({
    id: 'tags',
    version: '0.1.0',
    dependsOn: { notes: '^0.1.0' },
    services: {
      createViaNotes: defineService({
        input: z.object({ title: z.string() }),
        output: z.string(),
        permission: 'tags.create',
        kind: 'mutation',
        async handler(input, ctx) {
          const note = await ctx.plugin(notesRef).create({ title: input.title });
          return note.id;
        },
      }),
    },
    hooks: [
      {
        target: 'notes.create',
        when: 'before',
        handler: (input, ctx) => {
          trace.push(`before:tags:${ctx.internal ? 'internal' : 'entry'}`);
          const i = input as { title: string };
          return Promise.resolve(i.title === 'shout' ? { ...i, title: 'SHOUT' } : undefined);
        },
      },
      {
        target: 'notes.*',
        when: 'after',
        handler: (_args, ctx) => {
          trace.push(`after:tags:${ctx.service}`);
          return Promise.resolve();
        },
      },
    ],
    listeners: [
      defineListener({
        id: 'trace',
        event: noteCreated,
        mode: 'sync',
        handler: (event) => {
          trace.push(`sync:${event.payload.title}`);
          return Promise.resolve();
        },
      }),
      defineListener({
        id: 'collect',
        event: noteCreated,
        mode: 'async',
        handler: (event) => {
          if (asyncControl.alwaysFail) return Promise.reject(new Error('listener down'));
          if (asyncControl.failTimes > 0) {
            asyncControl.failTimes--;
            return Promise.reject(new Error('listener hiccup'));
          }
          delivered.push(event);
          return Promise.resolve();
        },
      }),
    ],
    contributes: [contribute(titleFormatters, { format: (t: string) => t.trim() })],
    extensionFields: [
      extensionField({
        entity: 'notes.note',
        key: 'color',
        schema: z.enum(['red', 'blue']).optional(),
      }),
      extensionField({
        entity: 'notes.note',
        key: 'secret',
        schema: z.string().optional(),
        pii: true,
      }),
    ],
  });
}

export function resetFixtures(): void {
  trace.length = 0;
  failures.create.length = 0;
  delivered.length = 0;
  asyncControl.failTimes = 0;
  asyncControl.alwaysFail = false;
}
