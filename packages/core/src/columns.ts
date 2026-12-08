// SPDX-License-Identifier: MIT
import { jsonb } from 'drizzle-orm/pg-core';

export function customFieldsColumn() {
  return jsonb('custom_fields')
    .$type<Record<string, Record<string, unknown>>>()
    .notNull()
    .default({});
}
