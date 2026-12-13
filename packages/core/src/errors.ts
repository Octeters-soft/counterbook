// SPDX-License-Identifier: MIT

export type ErrorParams = Record<string, unknown>;

/**
 * An error's English message: a template whose `{name}` placeholders are filled from its params,
 * or a function of them. Only declared params are used, never request values outside them.
 */
export type ErrorMessage<P extends ErrorParams> = string | ((params: P) => string);

function show(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(show).join(', ');
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function render<P extends ErrorParams>(message: ErrorMessage<P>, params: P): string {
  if (typeof message === 'function') return message(params);
  return message.replace(/\{(\w+)\}/g, (_, name: string) => show(params[name]));
}

/** `PLATFORM_GRANT_ESCALATION` → `Platform grant escalation`, for errors without a message. */
export function defaultErrorMessage(code: string): string {
  const words = code.toLowerCase().split('_').join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class CounterbookError<P extends ErrorParams = ErrorParams> extends Error {
  readonly code: string;
  readonly status: number;
  readonly params: P;
  /** The translation key, `errors.<code>`, for hosts that show their own text. */
  readonly i18nKey: string;

  constructor(
    code: string,
    status: number,
    params: P,
    options?: { cause?: unknown; message?: ErrorMessage<P> },
  ) {
    super(render(options?.message ?? defaultErrorMessage(code), params), options);
    this.name = 'CounterbookError';
    this.code = code;
    this.status = status;
    this.params = params;
    this.i18nKey = `errors.${code}`;
  }

  toJSON(): { code: string; message: string; i18nKey: string; params: P } {
    return { code: this.code, message: this.message, i18nKey: this.i18nKey, params: this.params };
  }
}

export interface ErrorClass<P extends ErrorParams> {
  new (
    ...args: Record<string, never> extends P
      ? [params?: P, options?: { cause?: unknown }]
      : [params: P, options?: { cause?: unknown }]
  ): CounterbookError<P>;
  readonly code: string;
  readonly status: number;
  /** The message given to `defineError`, if any; undefined means the default from the code. */
  readonly message: ErrorMessage<P> | undefined;
  readonly is: (err: unknown) => err is CounterbookError<P>;
}

export function defineError<P extends ErrorParams = Record<string, never>>(
  code: string,
  options: { status: number; message?: ErrorMessage<P> },
): ErrorClass<P> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) {
    throw new Error(`Error codes must be UPPER_SNAKE_CASE: ${code}`);
  }
  const { status, message } = options;
  class DefinedError extends CounterbookError<P> {
    static readonly code = code;
    static readonly status = status;
    static readonly message = message;
    constructor(params?: P, opts?: { cause?: unknown }) {
      super(code, status, params ?? ({} as P), {
        ...(opts?.cause === undefined ? {} : { cause: opts.cause }),
        ...(message === undefined ? {} : { message }),
      });
    }
    static readonly is = (err: unknown): err is CounterbookError<P> =>
      err instanceof CounterbookError && err.code === code;
  }
  Object.defineProperty(DefinedError, 'name', { value: `CounterbookError(${code})` });
  return DefinedError;
}

export function isCounterbookError(err: unknown): err is CounterbookError {
  return err instanceof CounterbookError;
}

export const CoreConfigInvalid = defineError<{ problems: string[] }>('CORE_CONFIG_INVALID', {
  status: 500,
  message: 'The core configuration is invalid: {problems}.',
});
export const ValidationFailed = defineError<{
  issues: { path: (string | number)[]; message: string; code: string }[];
}>('VALIDATION_FAILED', {
  status: 400,
  message: (p) =>
    p.issues.length === 1 && p.issues[0]
      ? `Invalid input at ${p.issues[0].path.join('.') || 'the body'}: ${p.issues[0].message}`
      : `The input has ${p.issues.length} problems; see params.issues.`,
});
export const Unauthenticated = defineError('UNAUTHENTICATED', {
  status: 401,
  message: 'Sign in, or send valid credentials, to call this endpoint.',
});
export const Forbidden = defineError<{ permission: string; service: string }>('FORBIDDEN', {
  status: 403,
  message: 'You need the permission {permission} to call {service}.',
});
export const NotFound = defineError<{ entity?: string; id?: string }>('NOT_FOUND', {
  status: 404,
  message: (p) =>
    p.entity ? `No ${p.entity} with id ${p.id ?? '(none given)'} was found.` : 'Not found.',
});
export const Conflict = defineError<{ reason?: string }>('CONFLICT', {
  status: 409,
  message: (p) =>
    p.reason
      ? `The request conflicts with existing data (${p.reason}).`
      : 'The request conflicts with existing data.',
});
/** Postgres refused a value as out of range for its column, though the input passed validation. */
export const ValueOutOfRange = defineError<{ reason: 'numeric' | 'datetime' | 'length' }>(
  'VALUE_OUT_OF_RANGE',
  {
    status: 422,
    message: (p) =>
      p.reason === 'length'
        ? 'A value is too long to store.'
        : `A ${p.reason} value is out of the range that can be stored.`,
  },
);
/** The path exists, under other methods. */
export const MethodNotAllowed = defineError<{ method: string; allowed: string[] }>(
  'METHOD_NOT_ALLOWED',
  { status: 405, message: '{method} is not allowed here; use {allowed}.' },
);
export const IdempotencyKeyReused = defineError<{ key: string }>('IDEMPOTENCY_KEY_REUSED', {
  status: 409,
  message: 'The idempotency key {key} was already used for a different request.',
});
/** The stored response of this key held personal data that has since been erased. */
export const IdempotencyResponseErased = defineError<{ key: string }>(
  'IDEMPOTENCY_RESPONSE_ERASED',
  {
    status: 410,
    message:
      'The stored response for idempotency key {key} held personal data that has since been erased.',
  },
);
export const CallDepthExceeded = defineError<{ depth: number; service: string }>(
  'CALL_DEPTH_EXCEEDED',
  { status: 500, message: 'Service calls nested deeper than {depth} levels at {service}.' },
);
export const OrganizationRequired = defineError<{ service: string }>('ORGANIZATION_REQUIRED', {
  status: 400,
  message:
    '{service} needs an organization: set organizationId on the call or send the x-counterbook-organization header.',
});
export const OrganizationMismatch = defineError<{ expected: string; received: string }>(
  'ORGANIZATION_MISMATCH',
  {
    status: 400,
    message:
      'This call is for organization {received}, but its transaction group belongs to {expected}.',
  },
);
export const PluginNotDependency = defineError<{ caller: string; target: string }>(
  'PLUGIN_NOT_DEPENDENCY',
  { status: 500, message: 'Plugin {caller} called {target} without declaring it in dependsOn.' },
);
export const Internal = defineError<{ reason?: string }>('INTERNAL', {
  status: 500,
  message: (p) =>
    p.reason ? `Internal error: ${p.reason}` : 'Something went wrong on the server.',
});
export const NumberingSeriesUnknown = defineError<{ series: string }>('NUMBERING_SERIES_UNKNOWN', {
  status: 500,
  message: 'No numbering series {series} is registered.',
});
export const NumberingFormatInvalid = defineError<{ format: string; reason: string }>(
  'NUMBERING_FORMAT_INVALID',
  { status: 422, message: 'The numbering format {format} is invalid: {reason}.' },
);
