import { scrubString } from "../envelope.js";

export const MIN_HTTP_TIMEOUT_MS = 5_000;
export const MAX_HTTP_TIMEOUT_MS = 300_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BASE_DELAY_MS = 250;
export const DEFAULT_MAX_DELAY_MS = 5_000;

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface FetchWithRetryOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: RequestInit["body"];
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly redirect?: RequestInit["redirect"];
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export class HttpTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly url: string;

  constructor(url: string, timeoutMs: number, cause?: unknown) {
    super(`HTTP request to ${scrubUrlForLogs(url)} timed out after ${timeoutMs}ms.`);
    this.name = "HttpTimeoutError";
    this.url = scrubUrlForLogs(url);
    this.timeoutMs = timeoutMs;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export class HttpNetworkError extends Error {
  readonly url: string;

  constructor(url: string, message: string, cause?: unknown) {
    super(`HTTP request to ${scrubUrlForLogs(url)} failed: ${scrubString(message)}`);
    this.name = "HttpNetworkError";
    this.url = scrubUrlForLogs(url);
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export function scrubUrlForLogs(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
    }
    return scrubString(parsed.toString());
  } catch {
    return scrubString(rawUrl);
  }
}

export function clampHttpTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_HTTP_TIMEOUT_MS;
  }
  return Math.min(MAX_HTTP_TIMEOUT_MS, Math.max(MIN_HTTP_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

export function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (retryAfterHeader === null) {
    return null;
  }
  const trimmed = retryAfterHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null;
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return null;
}

export function computeFullJitterDelayMs(params: {
  readonly attempt: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryAfterMs?: number | null;
  readonly random?: () => number;
}): number {
  const { attempt, baseDelayMs, maxDelayMs, retryAfterMs = null } = params;
  const random = params.random ?? Math.random;

  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  }

  const exponent = Math.max(0, attempt - 1);
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const sample = Math.min(1, Math.max(0, random()));
  return Math.floor(sample * ceiling);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError" || error.name === "AbortError";
}

export async function fetchWithRetry(
  url: string,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const timeoutMs = clampHttpTimeout(options.timeoutMs);
  const maxAttempts = Math.min(
    DEFAULT_MAX_ATTEMPTS,
    Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
  );
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const canRetry = isIdempotentMethod(method);
  const totalAttempts = canRetry ? maxAttempts : 1;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("Timeout", "TimeoutError")),
      timeoutMs,
    );

    try {
      const init: RequestInit = {
        method,
        signal: controller.signal,
        ...(options.headers !== undefined ? { headers: { ...options.headers } } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.redirect !== undefined ? { redirect: options.redirect } : {}),
      };

      const response = await fetchImpl(url, init);
      clearTimeout(timer);

      if (attempt < totalAttempts && isRetryableStatus(response.status)) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => undefined);
        const delayMs = computeFullJitterDelayMs({
          attempt,
          baseDelayMs,
          maxDelayMs,
          retryAfterMs,
          ...(options.random !== undefined ? { random: options.random } : {}),
        });
        await sleep(delayMs);
        continue;
      }

      return response;
    } catch (error) {
      clearTimeout(timer);
      const timedOut = controller.signal.aborted || isAbortOrTimeoutError(error);

      if (attempt < totalAttempts) {
        const delayMs = computeFullJitterDelayMs({
          attempt,
          baseDelayMs,
          maxDelayMs,
          ...(options.random !== undefined ? { random: options.random } : {}),
        });
        await sleep(delayMs);
        continue;
      }

      if (timedOut) {
        throw new HttpTimeoutError(url, timeoutMs, error);
      }

      const message = error instanceof Error ? error.message : "Unknown network error";
      throw new HttpNetworkError(url, message, error);
    }
  }

  throw new HttpNetworkError(url, "Exhausted retry attempts.");
}
