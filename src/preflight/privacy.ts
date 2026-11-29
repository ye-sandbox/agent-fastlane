import { type FetchLike, fetchWithRetry, scrubUrlForLogs } from "../http/client.js";

export interface PrivacyUrlCheckResult {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly url: string | null;
  readonly statusCode: number | null;
  readonly methodUsed: "HEAD" | "GET" | null;
  readonly errorCode: "PRIVACY_URL_UNREACHABLE" | null;
  readonly message: string | null;
  readonly warning: string | null;
}

export interface CheckPrivacyPolicyUrlOptions {
  readonly privacyPolicyUrl?: string;
  readonly requireRecommendation?: boolean;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function checkPrivacyPolicyUrl(
  options: CheckPrivacyPolicyUrlOptions,
): Promise<PrivacyUrlCheckResult> {
  if (options.privacyPolicyUrl === undefined) {
    return {
      ok: true,
      checked: false,
      url: null,
      statusCode: null,
      methodUsed: null,
      errorCode: null,
      message: null,
      warning: options.requireRecommendation
        ? "No `privacyPolicyUrl` is configured in agent-fastlane.config.json; store review may require a live privacy policy URL when host or data permissions are declared."
        : null,
    };
  }

  const safeUrl = scrubUrlForLogs(options.privacyPolicyUrl);
  const baseHttpOptions = {
    redirect: "follow" as const,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  };

  try {
    let methodUsed: "HEAD" | "GET" = "HEAD";
    let response = await fetchWithRetry(options.privacyPolicyUrl, {
      ...baseHttpOptions,
      method: "HEAD",
    });

    if (response.status === 405 || response.status === 501) {
      await response.body?.cancel().catch(() => undefined);
      methodUsed = "GET";
      response = await fetchWithRetry(options.privacyPolicyUrl, {
        ...baseHttpOptions,
        method: "GET",
      });
    }

    const statusCode = response.status;
    await response.body?.cancel().catch(() => undefined);

    if (statusCode === 200) {
      return {
        ok: true,
        checked: true,
        url: safeUrl,
        statusCode,
        methodUsed,
        errorCode: null,
        message: null,
        warning: null,
      };
    }

    return {
      ok: false,
      checked: true,
      url: safeUrl,
      statusCode,
      methodUsed,
      errorCode: "PRIVACY_URL_UNREACHABLE",
      message: `Privacy policy URL ${safeUrl} returned HTTP ${statusCode} (expected 200).`,
      warning: null,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown HTTP error";
    return {
      ok: false,
      checked: true,
      url: safeUrl,
      statusCode: null,
      methodUsed: "HEAD",
      errorCode: "PRIVACY_URL_UNREACHABLE",
      message: reason,
      warning: null,
    };
  }
}
