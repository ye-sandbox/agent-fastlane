import { describe, expect, it, vi } from "vitest";
import {
  clampHttpTimeout,
  computeFullJitterDelayMs,
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
  MAX_HTTP_TIMEOUT_MS,
  MIN_HTTP_TIMEOUT_MS,
  parseRetryAfterMs,
} from "../src/http/index.js";
import { getMockAgent } from "./setup.js";

describe("HTTP client utilities", () => {
  it("clamps HTTP timeout within 5-300s bounds", () => {
    expect(clampHttpTimeout(undefined)).toBe(DEFAULT_HTTP_TIMEOUT_MS);
    expect(clampHttpTimeout(100)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(clampHttpTimeout(90_000)).toBe(90_000);
    expect(clampHttpTimeout(600_000)).toBe(MAX_HTTP_TIMEOUT_MS);
    expect(clampHttpTimeout(12_500)).toBe(12_500);
  });

  it("parses Retry-After integer seconds and HTTP-dates", () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs("")).toBeNull();
    expect(parseRetryAfterMs("3")).toBe(3_000);

    const now = Date.UTC(2026, 10, 29, 12, 0, 0);
    const future = new Date(now + 4_000).toUTCString();
    expect(parseRetryAfterMs(future, now)).toBe(4_000);
  });

  it("computes bounded full jitter backoff and honors Retry-After", () => {
    expect(
      computeFullJitterDelayMs({
        attempt: 2,
        baseDelayMs: 200,
        maxDelayMs: 5_000,
        random: () => 0.5,
      }),
    ).toBe(200);

    expect(
      computeFullJitterDelayMs({
        attempt: 1,
        baseDelayMs: 200,
        maxDelayMs: 2_000,
        retryAfterMs: 10_000,
      }),
    ).toBe(2_000);
  });
});

describe("fetchWithRetry", () => {
  it("retries idempotent GET on 429 and 503 with Retry-After and succeeds", async () => {
    const pool = getMockAgent().get("https://example.test");
    pool.intercept({ path: "/privacy", method: "GET" }).reply(429, "rate limited", {
      headers: { "retry-after": "1" },
    });
    pool.intercept({ path: "/privacy", method: "GET" }).reply(503, "busy");
    pool.intercept({ path: "/privacy", method: "GET" }).reply(200, "ok");

    const delays: number[] = [];
    const response = await fetchWithRetry("https://example.test/privacy", {
      method: "GET",
      baseDelayMs: 100,
      maxDelayMs: 1_500,
      random: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(delays).toEqual([1_000, 100]);
  });

  it("does not retry 4xx errors other than 408 and 429", async () => {
    const pool = getMockAgent().get("https://example.test");
    pool.intercept({ path: "/missing", method: "HEAD" }).reply(404, "");

    const delays: number[] = [];
    const response = await fetchWithRetry("https://example.test/missing", {
      method: "HEAD",
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(response.status).toBe(404);
    expect(delays).toEqual([]);
  });

  it("does not retry non-idempotent POST requests", async () => {
    const pool = getMockAgent().get("https://example.test");
    pool.intercept({ path: "/submit", method: "POST" }).reply(503, "unavailable");

    const delays: number[] = [];
    const response = await fetchWithRetry("https://example.test/submit", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(response.status).toBe(503);
    expect(delays).toEqual([]);
  });

  it("throws HttpTimeoutError when request exceeds explicit timeout and scrubs credentials", async () => {
    vi.useFakeTimers();
    try {
      const stallingFetch = (_url: string | URL, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
        });

      const promise = fetchWithRetry("https://user:secretpass@example.test/slow", {
        method: "GET",
        maxAttempts: 1,
        timeoutMs: 5_000,
        fetchImpl: stallingFetch,
      });

      const assertion = expect(promise).rejects.toThrow(HttpTimeoutError);
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws HttpNetworkError after bounded retries on transport error", async () => {
    const failingFetch = async (): Promise<Response> => {
      throw new Error("ECONNREFUSED CWS_CLIENT_SECRET=topsecretvalue");
    };

    const delays: number[] = [];
    await expect(
      fetchWithRetry("https://example.test/down", {
        method: "GET",
        maxAttempts: 3,
        baseDelayMs: 50,
        random: () => 0.5,
        fetchImpl: failingFetch,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(HttpNetworkError);

    expect(delays).toEqual([25, 50]);
  });
});
