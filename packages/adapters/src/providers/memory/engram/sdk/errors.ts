// Structured error model — mirrors the Python SDK's exception hierarchy
// (sdk/engram-client/engram_client/client.py) and the server contract in
// docs/api-errors.md: every error body is `{"detail": string | object | array}`.
//
// Credential hygiene: these errors never capture request headers, URLs, or
// any other place a bearer token could live. The API key can never appear in
// an error message, a stack trace, or a serialized error.

/** Base class for all SDK errors. */
export class EngramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * A successful (2xx) response whose body was not valid JSON — a protocol
 * violation, e.g. an HTML interstitial from a misrouted proxy or truncated
 * JSON. Not an HTTP error (the status was fine), so it carries no status
 * classification; the message is static and never echoes the body.
 */
export class EngramProtocolError extends EngramError {}

/** An HTTP 4xx/5xx response from the Engram API. */
export class EngramHTTPError extends EngramError {
  /** HTTP status code (e.g. 403). */
  readonly statusCode: number;
  /** The `detail` member of the error body when present, otherwise the whole body. */
  readonly detail: unknown;
  /** The raw parsed body (JSON value, or the response text if not JSON). */
  readonly body: unknown;
  /** Parsed `Retry-After` header in seconds when the server sent one (e.g. feedback 429). */
  readonly retryAfterSeconds: number | null;

  constructor(
    statusCode: number,
    detail: unknown,
    body: unknown,
    retryAfterSeconds: number | null = null,
  ) {
    const message = typeof detail === "string" && detail.length > 0 ? detail : `HTTP ${statusCode}`;
    super(`[${statusCode}] ${message}`);
    this.statusCode = statusCode;
    this.detail = detail;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 401 / 403 — authentication or authorization failure (denied calls). */
export class EngramAuthError extends EngramHTTPError {}

/** 404 — resource not found (also the non-disclosing denial for inaccessible items). */
export class EngramNotFoundError extends EngramHTTPError {}

/** 422 — request failed validation (semantic or secret-pattern). */
export class EngramValidationError extends EngramHTTPError {}

/** Any other 4xx response (includes 429 feedback rate limits — see retryAfterSeconds). */
export class EngramClientError extends EngramHTTPError {}

/** 5xx — server-side failure. */
export class EngramServerError extends EngramHTTPError {}

/**
 * Classify an error response exactly like the Python SDK: purely by status
 * code, with the structured `detail` passed through untouched.
 */
export function errorForResponse(
  statusCode: number,
  body: unknown,
  retryAfterSeconds: number | null = null,
): EngramHTTPError {
  const detail = extractDetail(body);
  if (statusCode === 401 || statusCode === 403) {
    return new EngramAuthError(statusCode, detail, body, retryAfterSeconds);
  }
  if (statusCode === 404) {
    return new EngramNotFoundError(statusCode, detail, body, retryAfterSeconds);
  }
  if (statusCode === 422) {
    return new EngramValidationError(statusCode, detail, body, retryAfterSeconds);
  }
  if (statusCode >= 400 && statusCode < 500) {
    return new EngramClientError(statusCode, detail, body, retryAfterSeconds);
  }
  return new EngramServerError(statusCode, detail, body, retryAfterSeconds);
}

function extractDetail(body: unknown): unknown {
  if (typeof body === "object" && body !== null && "detail" in body) {
    return (body as { detail: unknown }).detail;
  }
  return body;
}

/**
 * Parse a `Retry-After` header: delta-seconds or an HTTP-date.
 * Returns null when absent or unparseable.
 */
export function parseRetryAfter(header: string | null): number | null {
  if (header === null || header === "") {
    return null;
  }
  const seconds = Number.parseInt(header, 10);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds);
  }
  const at = Date.parse(header);
  if (Number.isFinite(at)) {
    return Math.max(0, Math.ceil((at - Date.now()) / 1000));
  }
  return null;
}
