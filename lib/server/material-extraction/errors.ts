import type {
  MaterialExtractionReasonCode,
  MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';

/** An extraction failure whose retryability is known at the point of origin. */
export class MaterialExtractionError extends Error {
  readonly reasonCode?: MaterialExtractionReasonCode;
  /** The numbers the reason's explanation states (`too_many_pages`: pages, limit). */
  readonly reasonValues?: MaterialExtractionReasonValues;
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions & {
      reasonCode?: MaterialExtractionReasonCode;
      reasonValues?: MaterialExtractionReasonValues;
    },
  ) {
    super(message, options);
    this.name = 'MaterialExtractionError';
    this.reasonCode = options?.reasonCode;
    if (options?.reasonValues) this.reasonValues = options.reasonValues;
  }
}

/**
 * A parsing service refused the source itself (a PDF over its page limit):
 * the same bytes fail the same way again, so the attempt is not retried and
 * the provider walk stops here rather than handing the source to another
 * provider the deployment did not choose for it.
 */
export class MaterialSourceRefusedError extends MaterialExtractionError {
  constructor(
    message: string,
    options: ErrorOptions & {
      reasonCode: MaterialExtractionReasonCode;
      reasonValues?: MaterialExtractionReasonValues;
    },
  ) {
    super(message, false, options);
    this.name = 'MaterialSourceRefusedError';
  }
}

/** The host's `authorizeMaterial` refused the file or its text; code and message are the host's own. */
export class MaterialRefusedError extends MaterialExtractionError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message, false, { reasonCode: 'refused' });
    this.name = 'MaterialRefusedError';
  }
}

/** A service answered with an error status, which decides whether to try again. */
export class ServiceStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ServiceStatusError';
  }
}

/** The host's `wrapExecution` did not let an extraction run; its message is the host's own. */
export class ExtractionRefusedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ExtractionRefusedError';
  }
}

/** Remove what an error text must not carry into a log: keys, and what signs a URL. */
export function redactSecrets(text: string): string {
  return text
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@"'<>]*@)?([^\s?#"'<>)]*)(?:[?#][^\s"'<>)]*)?/gi,
      '$1$3',
    )
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]+/gi, '$1 [redacted]')
    .replace(
      /((?:api[-_ ]?key|access[-_ ]?key(?:[-_ ]?(?:id|secret))?|token|secret|signature|password)["']?\s*[:=]\s*["']?)[^\s"',;&)]+/gi,
      '$1[redacted]',
    )
    .replace(/\b(?:sk|ak|key)-[\w-]{8,}/gi, '[redacted]');
}

/** An extraction failure as the server's log states it, with what caused it. */
export function extractionLogText(error: unknown): string {
  const parts: string[] = [];
  for (let at = error, depth = 0; at !== undefined && at !== null && depth < 4; depth += 1) {
    const text = at instanceof Error ? at.message : String(at);
    if (!parts.some((part) => part.includes(text))) parts.push(text);
    at = at instanceof Error ? at.cause : undefined;
  }
  return redactSecrets(parts.join(': '));
}

/**
 * Why a parsing service (or the speech service a transcription uses) failed,
 * when someone can act on it: its key or quota, or that it could not be
 * reached, was busy or took too long. Undefined for anything else.
 */
export function serviceFailureReason(error: unknown): MaterialExtractionReasonCode | undefined {
  let transient = false;
  for (let at = error, depth = 0; at && depth < 4; depth += 1) {
    if (at instanceof MaterialExtractionError && at.reasonCode) return at.reasonCode;
    const { code, message, name } = at as { code?: unknown; message?: unknown; name?: unknown };
    const text = typeof message === 'string' ? message : String(at);
    const status =
      numericStatus(at) ?? Number(/(?:\bHTTP |\bstatus (?:code )?|\()(\d{3})\b/i.exec(text)?.[1]);
    if (
      name === 'ModelAuthorizationError' ||
      [401, 402, 403].includes(status) ||
      /\bAPI key\b.*\brequired\b|\bcredentials missing\b/i.test(text)
    ) {
      return 'service_credentials';
    }
    transient ||=
      status === 408 ||
      status === 429 ||
      status >= 500 ||
      isTransientExtractionError(at) ||
      ['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(String(code));
    at = (at as { cause?: unknown }).cause;
  }
  return transient ? 'service_unreachable' : undefined;
}

function numericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  for (const value of [candidate.status, candidate.statusCode, candidate.response?.status]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Retry only errors carrying a concrete transient transport/runtime signal. */
export function isTransientExtractionError(error: unknown): boolean {
  if (error instanceof MaterialExtractionError) return error.retryable;
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { retryable?: unknown }).retryable === 'boolean'
  ) {
    return (error as { retryable: boolean }).retryable;
  }
  const status = numericStatus(error);
  if (status !== undefined) {
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    if (status >= 400 && status <= 499) return false;
  }
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code.toUpperCase() : '';
  if (
    ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENETUNREACH'].includes(
      code,
    ) ||
    code.startsWith('08') ||
    code === '40001' ||
    code === '40P01' ||
    code.startsWith('53') ||
    ['57P01', '57P02', '57P03'].includes(code)
  ) {
    return true;
  }
  const name = typeof candidate?.name === 'string' ? candidate.name : '';
  const message = typeof candidate?.message === 'string' ? candidate.message : String(error ?? '');
  if (/\b(?:http(?: status)?|status(?: code)?)[ :=]*(5\d\d)\b/i.test(message)) return true;
  if (/\b(?:http(?: status)?|status(?: code)?)[ :=]*(4\d\d)\b/i.test(message)) return false;
  return (
    name === 'AbortError' ||
    /\b(?:timeout|timed out|network error|socket hang up|fetch failed|connection terminated)\b/i.test(
      message,
    )
  );
}
