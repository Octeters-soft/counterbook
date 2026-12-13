// SPDX-License-Identifier: MIT
import { isCounterbookError } from './errors.js';

/**
 * What core logs about an unexpected error. It never carries a query's bound parameters or
 * Postgres `detail`: both can hold personal data (`Key (email)=(…)`).
 */
export interface ErrorDescription {
  readonly name: string;
  /** The Counterbook error code, for a Counterbook error. */
  readonly code?: string;
  readonly message: string;
  /** The SQL text of a failed query, without its parameters. */
  readonly query?: string;
  readonly sqlState?: string;
  readonly pgMessage?: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
  /** Stack frames only; the message line is left out, since it may repeat the parameters. */
  readonly stack?: string;
}

const PARAMS = /\nparams:[\s\S]*$/;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Postgres' own error behind `err`, found by its five-character SQLSTATE. */
function pgCause(err: unknown): Record<string, unknown> | undefined {
  let current: unknown = err;
  for (let i = 0; i < 5 && current; i++) {
    if (typeof current === 'object') {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
        return current as Record<string, unknown>;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function describeError(err: unknown): ErrorDescription {
  if (!(err instanceof Error)) return { name: typeof err, message: String(err) };
  const pg = pgCause(err);
  const sqlState = str(pg?.code);
  let pgMessage = str(pg?.message);
  // Data exceptions (class 22) quote the offending value, as in `value "…" is out of range`.
  if (pgMessage && sqlState?.startsWith('22')) pgMessage = pgMessage.replace(/"[^"]*"/g, '"…"');
  const query = str((err as { query?: unknown }).query);
  const frames = err.stack
    ?.split('\n')
    .filter((line) => /^\s+at /.test(line))
    .join('\n');
  const table = str(pg?.table);
  const column = str(pg?.column);
  const constraint = str(pg?.constraint);
  return {
    name: err.name,
    ...(isCounterbookError(err) ? { code: err.code } : {}),
    message:
      (pg as unknown) === err && pgMessage !== undefined
        ? pgMessage
        : err.message.replace(PARAMS, ''),
    ...(query ? { query } : {}),
    ...(sqlState ? { sqlState } : {}),
    // A driver error's own message is already `message`.
    ...(pgMessage && (pg as unknown) !== err ? { pgMessage } : {}),
    ...(table ? { table } : {}),
    ...(column ? { column } : {}),
    ...(constraint ? { constraint } : {}),
    ...(frames ? { stack: frames } : {}),
  };
}

/** One line for a stored error, such as an outbox delivery's `last_error`. */
export function errorSummary(err: unknown): string {
  const d = describeError(err);
  const pg = d.sqlState ? ` [${d.sqlState}${d.pgMessage ? ` ${d.pgMessage}` : ''}]` : '';
  return `${d.name}: ${d.message}${pg}`;
}
