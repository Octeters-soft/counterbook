// SPDX-License-Identifier: MIT

export type ErrorParams = Record<string, unknown>;

export class CounterbookError<P extends ErrorParams = ErrorParams> extends Error {
  readonly code: string;
  readonly status: number;
  readonly params: P;
  readonly i18nKey: string;

  constructor(code: string, status: number, params: P, options?: { cause?: unknown }) {
    super(`errors.${code}`, options);
    this.name = 'CounterbookError';
    this.code = code;
    this.status = status;
    this.params = params;
    this.i18nKey = `errors.${code}`;
  }

  toJSON(): { code: string; message: string; params: P } {
    return { code: this.code, message: this.i18nKey, params: this.params };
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
  readonly is: (err: unknown) => err is CounterbookError<P>;
}

export function defineError<P extends ErrorParams = Record<string, never>>(
  code: string,
  options: { status: number },
): ErrorClass<P> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) {
    throw new Error(`Error codes must be UPPER_SNAKE_CASE: ${code}`);
  }
  const status = options.status;
  class DefinedError extends CounterbookError<P> {
    static readonly code = code;
    static readonly status = status;
    constructor(params?: P, opts?: { cause?: unknown }) {
      super(code, status, params ?? ({} as P), opts);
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
});
export const ValidationFailed = defineError<{
  issues: { path: (string | number)[]; message: string; code: string }[];
}>('VALIDATION_FAILED', { status: 400 });
export const Unauthenticated = defineError('UNAUTHENTICATED', { status: 401 });
export const Forbidden = defineError<{ permission: string; service: string }>('FORBIDDEN', {
  status: 403,
});
export const NotFound = defineError<{ entity?: string; id?: string }>('NOT_FOUND', {
  status: 404,
});
export const Conflict = defineError<{ reason?: string }>('CONFLICT', { status: 409 });
export const IdempotencyKeyReused = defineError<{ key: string }>('IDEMPOTENCY_KEY_REUSED', {
  status: 409,
});
/** The stored response of this key held personal data that has since been erased. */
export const IdempotencyResponseErased = defineError<{ key: string }>(
  'IDEMPOTENCY_RESPONSE_ERASED',
  { status: 410 },
);
export const CallDepthExceeded = defineError<{ depth: number; service: string }>(
  'CALL_DEPTH_EXCEEDED',
  { status: 500 },
);
export const OrganizationRequired = defineError<{ service: string }>('ORGANIZATION_REQUIRED', {
  status: 400,
});
export const OrganizationMismatch = defineError<{ expected: string; received: string }>(
  'ORGANIZATION_MISMATCH',
  { status: 400 },
);
export const PluginNotDependency = defineError<{ caller: string; target: string }>(
  'PLUGIN_NOT_DEPENDENCY',
  { status: 500 },
);
export const Internal = defineError<{ reason?: string }>('INTERNAL', { status: 500 });
export const NumberingSeriesUnknown = defineError<{ series: string }>('NUMBERING_SERIES_UNKNOWN', {
  status: 500,
});
export const NumberingFormatInvalid = defineError<{ format: string; reason: string }>(
  'NUMBERING_FORMAT_INVALID',
  { status: 422 },
);
