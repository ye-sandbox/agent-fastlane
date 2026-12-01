import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { MISSING_FIRST_LISTING_NEXT_STEP } from "../config/browser-fallback.js";
import {
  type ChromeAuthMode,
  type ResolvedChromeCredentials,
  resolveChromeCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import type { ChromePublishTarget, ChromeStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets, scrubString } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";

export const CWS_API_BASE_URL = "https://chromewebstore.googleapis.com";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CWS_OAUTH_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
export const CWS_OAUTH_READONLY_SCOPE = "https://www.googleapis.com/auth/chromewebstore.readonly";
export const DEFAULT_UPLOAD_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_UPLOAD_MAX_POLL_ATTEMPTS = 10;
export const TOKEN_EXPIRY_SKEW_SECONDS = 60;

export type CwsLifecycleStage = "config" | "upload" | "publish" | "status";

export type CwsErrorCode =
  | "MISSING_FIRST_LISTING"
  | "MISSING_CREDENTIALS"
  | "INVALID_SERVICE_ACCOUNT"
  | "AUTH_FAILED"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "UPLOAD_FAILED"
  | "UPLOAD_TIMEOUT"
  | "PUBLISH_REJECTED"
  | "RATE_LIMITED"
  | "CWS_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

export const CwsPublishTypeSchema = z.enum(["DEFAULT_PUBLISH", "STAGED_PUBLISH"]);
export type CwsPublishType = z.infer<typeof CwsPublishTypeSchema>;

export const CwsUploadStateSchema = z.enum([
  "UPLOAD_STATE_UNSPECIFIED",
  "SUCCEEDED",
  "IN_PROGRESS",
  "UPLOAD_IN_PROGRESS",
  "FAILED",
  "NOT_FOUND",
]);
export type CwsUploadState = z.infer<typeof CwsUploadStateSchema>;

export const CwsItemStateSchema = z.enum([
  "ITEM_STATE_UNSPECIFIED",
  "PENDING_REVIEW",
  "STAGED",
  "PUBLISHED",
  "PUBLISHED_TO_TESTERS",
  "REJECTED",
  "CANCELLED",
]);
export type CwsItemState = z.infer<typeof CwsItemStateSchema>;

export const ServiceAccountKeySchema = z.object({
  type: z.string().optional(),
  project_id: z.string().optional(),
  private_key_id: z.string().min(1).optional(),
  private_key: z
    .string()
    .min(1)
    .refine((value) => value.includes("BEGIN") && value.includes("PRIVATE KEY"), {
      message: "Service account private_key must be a valid PEM private key.",
    }),
  client_email: z.email(),
  client_id: z.string().optional(),
  token_uri: z.url({ protocol: /^https?$/ }).optional(),
});

export type ServiceAccountKey = z.infer<typeof ServiceAccountKeySchema>;

const GoogleOAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
});

const CwsUploadResponseSchema = z
  .object({
    name: z.string().optional(),
    itemId: z.string().optional(),
    crxVersion: z.string().optional(),
    uploadState: z.string().optional(),
  })
  .passthrough();

const CwsDistributionChannelSchema = z
  .object({
    crxVersion: z.string().optional(),
    deployPercentage: z.number().optional(),
  })
  .passthrough();

const CwsItemRevisionStatusSchema = z
  .object({
    state: z.string().optional(),
    distributionChannels: z.array(CwsDistributionChannelSchema).optional(),
  })
  .passthrough();

const CwsFetchStatusResponseSchema = z
  .object({
    name: z.string().optional(),
    itemId: z.string().optional(),
    lastAsyncUploadState: z.string().optional(),
    takenDown: z.boolean().optional(),
    warned: z.boolean().optional(),
    publishedItemRevisionStatus: CwsItemRevisionStatusSchema.optional(),
    submittedItemRevisionStatus: CwsItemRevisionStatusSchema.optional(),
  })
  .passthrough();

const CwsPublishResponseSchema = z
  .object({
    name: z.string().optional(),
    itemId: z.string().optional(),
    state: z.string().optional(),
  })
  .passthrough();

const GoogleApiErrorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: z.number().optional(),
        message: z.string().optional(),
        status: z.string().optional(),
        details: z.array(z.unknown()).optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type CwsAuthCredentials = Extract<ResolvedChromeCredentials, { readonly ok: true }>;

export interface CwsTokenResult {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  readonly tokenType: string;
  readonly expiresAt: string;
  readonly authMode: ChromeAuthMode;
}

export interface CwsUploadRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "Content-Type": "application/zip";
  };
  readonly artifactPath: string | null;
  readonly byteLength: number;
}

export interface CwsUploadResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "upload";
  readonly status: "UPLOADED" | "UPLOAD_IN_PROGRESS" | "DRY_RUN_OK";
  readonly publisherId: string;
  readonly extensionId: string;
  readonly authMode: ChromeAuthMode;
  readonly crxVersion: string | null;
  readonly uploadState: string | null;
  readonly resourceName: string;
  readonly polledAttempts: number;
  readonly requestPreview?: CwsUploadRequestPreview;
}

export interface CwsFetchStatusResult {
  readonly ok: true;
  readonly stage: "status";
  readonly status: string;
  readonly publisherId: string;
  readonly extensionId: string;
  readonly resourceName: string;
  readonly lastAsyncUploadState: string | null;
  readonly takenDown: boolean;
  readonly warned: boolean;
  readonly publishedState: string | null;
  readonly publishedVersion: string | null;
  readonly publishedDeployPercentage: number | null;
  readonly submittedState: string | null;
  readonly submittedVersion: string | null;
  readonly checkedAt: string;
}

export interface CwsPublishPayload {
  readonly publishType: CwsPublishType;
  readonly deployInfos?: readonly [{ readonly deployPercentage: number }];
  readonly skipReview?: boolean;
}

export interface CwsPublishRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "Content-Type": "application/json";
  };
  readonly body: CwsPublishPayload;
}

export interface CwsPublishResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "publish";
  readonly status: string;
  readonly publisherId: string;
  readonly extensionId: string;
  readonly authMode: ChromeAuthMode;
  readonly requestedPublishTarget: ChromePublishTarget;
  readonly publishType: CwsPublishType;
  readonly state: string | null;
  readonly resourceName: string;
  readonly warnings: readonly string[];
  readonly requestPreview?: CwsPublishRequestPreview;
}

export interface CwsClientOptions {
  readonly credentials: CwsAuthCredentials;
  readonly apiBaseUrl?: string;
  readonly oauthTokenUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly scope?: string;
}

export interface CwsUploadOptions {
  readonly artifactPath?: string;
  readonly packageBytes?: Uint8Array;
  readonly dryRun?: boolean;
  readonly waitForUpload?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface CwsPublishOptions {
  readonly publishTarget?: ChromePublishTarget;
  readonly publishType?: CwsPublishType;
  readonly deployPercentage?: number;
  readonly skipReview?: boolean;
  readonly dryRun?: boolean;
}

const REDACTED = "[REDACTED]";

function collectSecretValues(
  credentials: CwsAuthCredentials,
  extraSecrets: readonly string[],
): string[] {
  const secrets = new Set<string>();
  if (credentials.authMode === "oauth2") {
    secrets.add(credentials.clientSecret);
    secrets.add(credentials.refreshToken);
  } else {
    secrets.add(credentials.serviceAccountJson);
  }
  for (const secret of extraSecrets) {
    if (secret.trim().length > 0) {
      secrets.add(secret);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function scrubKnownSecrets(input: string, secrets: readonly string[] = []): string {
  let sanitized = scrubString(input);
  for (const secret of secrets) {
    if (secret.length >= 4 && sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join(REDACTED);
    }
  }
  return sanitized;
}

function scrubDetailsWithKnownSecrets(
  details: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  const scrubbed = scrubSecrets(details);
  if (typeof scrubbed !== "object" || scrubbed === null || Array.isArray(scrubbed)) {
    return {};
  }
  const serialized = scrubKnownSecrets(JSON.stringify(scrubbed), secrets);
  try {
    const parsed = JSON.parse(serialized) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return scrubbed as Record<string, unknown>;
  }
  return scrubbed as Record<string, unknown>;
}

export class CwsAdapterError extends Error {
  readonly code: CwsErrorCode;
  readonly stage: CwsLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly statusCode: number | null;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;

  constructor(params: {
    readonly code: CwsErrorCode;
    readonly stage: CwsLifecycleStage;
    readonly actionRequired: ActionRequired;
    readonly message: string;
    readonly nextStep: string;
    readonly statusCode?: number | null;
    readonly details?: Record<string, unknown>;
    readonly knownSecrets?: readonly string[];
    readonly cause?: unknown;
  }) {
    const knownSecrets = params.knownSecrets ?? [];
    const safeMessage = scrubKnownSecrets(params.message, knownSecrets);
    super(safeMessage);
    this.name = "CwsAdapterError";
    this.code = params.code;
    this.stage = params.stage;
    this.actionRequired = params.actionRequired;
    this.statusCode = params.statusCode ?? null;
    this.nextStep = scrubKnownSecrets(params.nextStep, knownSecrets);
    this.details = scrubDetailsWithKnownSecrets(params.details ?? {}, knownSecrets);
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }
}

export function assertChromeCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: ChromeStoreConfig,
  stage: CwsLifecycleStage = "config",
): CwsAuthCredentials {
  const resolved = resolveChromeCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new CwsAdapterError({
      code: resolved.errorCode,
      stage,
      actionRequired: resolved.actionRequired,
      message:
        resolved.errorCode === "MISSING_FIRST_LISTING"
          ? "Chrome Web Store extensionId is missing; initial listing must exist before API access."
          : `Missing Chrome Web Store credentials: ${resolved.missingKeys.join(", ")}.`,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    });
  }
  return resolved;
}

export function assertCwsListingIdentifiers(
  publisherId: string,
  extensionId: string,
  stage: CwsLifecycleStage,
): void {
  if (extensionId.trim().length === 0) {
    throw new CwsAdapterError({
      code: "MISSING_FIRST_LISTING",
      stage,
      actionRequired: "agent",
      message:
        "Chrome Web Store extensionId is required. Initial listing creation is not supported via CWS API v2.",
      nextStep: MISSING_FIRST_LISTING_NEXT_STEP,
    });
  }
  if (publisherId.trim().length === 0) {
    throw new CwsAdapterError({
      code: "MISSING_CREDENTIALS",
      stage,
      actionRequired: "human",
      message: "Chrome Web Store publisherId is missing.",
      nextStep: "Set CWS_PUBLISHER_ID in .env or stores.chrome.publisherId in config.",
    });
  }
}

export function parseServiceAccountKey(rawOrPath: string): ServiceAccountKey {
  const trimmed = rawOrPath.trim();
  let jsonText = trimmed;

  if (!trimmed.startsWith("{")) {
    if (!existsSync(trimmed)) {
      throw new CwsAdapterError({
        code: "INVALID_SERVICE_ACCOUNT",
        stage: "config",
        actionRequired: "human",
        message: "CWS_SERVICE_ACCOUNT_JSON file path does not exist.",
        nextStep:
          "Provide a valid service account JSON payload or existing file path in CWS_SERVICE_ACCOUNT_JSON.",
      });
    }
    try {
      jsonText = readFileSync(trimmed, "utf8");
    } catch (error) {
      throw new CwsAdapterError({
        code: "INVALID_SERVICE_ACCOUNT",
        stage: "config",
        actionRequired: "human",
        message: "Failed to read CWS_SERVICE_ACCOUNT_JSON file.",
        nextStep: "Verify read permissions and contents of CWS_SERVICE_ACCOUNT_JSON.",
        cause: error,
      });
    }
  }

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(jsonText);
  } catch (error) {
    throw new CwsAdapterError({
      code: "INVALID_SERVICE_ACCOUNT",
      stage: "config",
      actionRequired: "human",
      message: "CWS_SERVICE_ACCOUNT_JSON is not valid JSON.",
      nextStep: "Replace CWS_SERVICE_ACCOUNT_JSON with a valid Google Service Account JSON key.",
      knownSecrets: [rawOrPath, jsonText],
      cause: error,
    });
  }

  const parsed = ServiceAccountKeySchema.safeParse(rawParsed);
  if (!parsed.success) {
    const issuePaths = parsed.error.issues.map((issue) => issue.path.join(".") || "root");
    throw new CwsAdapterError({
      code: "INVALID_SERVICE_ACCOUNT",
      stage: "config",
      actionRequired: "human",
      message: `Invalid Google Service Account key fields: ${issuePaths.join(", ")}.`,
      nextStep:
        "Ensure CWS_SERVICE_ACCOUNT_JSON contains valid client_email and PEM private_key fields.",
      details: { invalidFields: issuePaths },
      knownSecrets: [rawOrPath, jsonText],
    });
  }

  return parsed.data;
}

export function createServiceAccountJwt(
  serviceAccount: ServiceAccountKey,
  options: {
    readonly scope?: string;
    readonly nowMs?: number;
    readonly tokenUri?: string;
  } = {},
): string {
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1_000);
  const audience = options.tokenUri ?? serviceAccount.token_uri ?? GOOGLE_OAUTH_TOKEN_URL;
  const scope = options.scope ?? CWS_OAUTH_SCOPE;

  const header = {
    alg: "RS256",
    typ: "JWT",
    ...(serviceAccount.private_key_id !== undefined ? { kid: serviceAccount.private_key_id } : {}),
  };

  const payload = {
    iss: serviceAccount.client_email,
    scope,
    aud: audience,
    iat: nowSeconds,
    exp: nowSeconds + 3_600,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(serviceAccount.private_key).toString("base64url");
    return `${signingInput}.${signature}`;
  } catch (error) {
    throw new CwsAdapterError({
      code: "INVALID_SERVICE_ACCOUNT",
      stage: "config",
      actionRequired: "human",
      message: "Failed to sign Service Account RS256 JWT with private_key.",
      nextStep:
        "Verify that CWS_SERVICE_ACCOUNT_JSON contains a valid RSA private_key in PEM format.",
      knownSecrets: [serviceAccount.private_key],
      cause: error,
    });
  }
}

function buildItemResourcePath(publisherId: string, extensionId: string): string {
  const encodedPublisher = encodeURIComponent(publisherId);
  const encodedItem = encodeURIComponent(extensionId);
  return `publishers/${encodedPublisher}/items/${encodedItem}`;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

async function safeReadJsonOrText(
  response: Response,
  knownSecrets: readonly string[],
): Promise<{ readonly parsed: unknown | null; readonly textSnippet: string }> {
  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    return { parsed: null, textSnippet: "" };
  }
  const scrubbedText = scrubKnownSecrets(rawText, knownSecrets);
  try {
    return {
      parsed: JSON.parse(rawText) as unknown,
      textSnippet: scrubbedText.slice(0, 500),
    };
  } catch {
    return {
      parsed: null,
      textSnippet: scrubbedText.slice(0, 500),
    };
  }
}

function extractGoogleApiErrorInfo(
  parsed: unknown | null,
  textSnippet: string,
  knownSecrets: readonly string[],
): { readonly message: string; readonly apiStatus: string | null } {
  if (parsed !== null) {
    const errorEnvelope = GoogleApiErrorEnvelopeSchema.safeParse(parsed);
    if (errorEnvelope.success) {
      const msg = errorEnvelope.data.error.message ?? textSnippet;
      return {
        message: scrubKnownSecrets(msg, knownSecrets),
        apiStatus: errorEnvelope.data.error.status ?? null,
      };
    }
  }
  return {
    message: textSnippet || "Chrome Web Store API request failed.",
    apiStatus: null,
  };
}

function mapCwsHttpError(params: {
  readonly status: number;
  readonly stage: CwsLifecycleStage;
  readonly parsedBody: unknown | null;
  readonly textSnippet: string;
  readonly knownSecrets: readonly string[];
}): CwsAdapterError {
  const { status, stage, parsedBody, textSnippet, knownSecrets } = params;
  const { message, apiStatus } = extractGoogleApiErrorInfo(parsedBody, textSnippet, knownSecrets);
  const lowerMessage = message.toLowerCase();

  if (status === 401) {
    return new CwsAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `Chrome Web Store authentication failed (HTTP 401): ${message}`,
      nextStep:
        "Verify CWS_CLIENT_ID / CWS_CLIENT_SECRET / CWS_REFRESH_TOKEN or CWS_SERVICE_ACCOUNT_JSON permissions.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 403) {
    return new CwsAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `Chrome Web Store access forbidden (HTTP 403): ${message}`,
      nextStep:
        "Ensure the OAuth client or Service Account email is granted publish permissions in the Chrome Web Store Developer Dashboard.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 404) {
    const missingItem =
      lowerMessage.includes("item") ||
      lowerMessage.includes("publisher") ||
      lowerMessage.includes("not found") ||
      apiStatus === "NOT_FOUND";
    return new CwsAdapterError({
      code: missingItem ? "MISSING_FIRST_LISTING" : "CWS_API_ERROR",
      stage,
      actionRequired: missingItem ? "agent" : "human",
      statusCode: status,
      message: `Chrome Web Store item or publisher not found (HTTP 404): ${message}`,
      nextStep: missingItem
        ? MISSING_FIRST_LISTING_NEXT_STEP
        : "Verify CWS_PUBLISHER_ID and CWS_EXTENSION_ID, and confirm the initial item listing exists in the Chrome Developer Dashboard.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 429) {
    return new CwsAdapterError({
      code: "RATE_LIMITED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `Chrome Web Store API rate limit exceeded (HTTP 429): ${message}`,
      nextStep: "Wait briefly and retry the Chrome Web Store API request.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (stage === "upload" && status >= 400 && status < 500) {
    return new CwsAdapterError({
      code: "UPLOAD_FAILED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `Chrome Web Store package upload rejected (HTTP ${status}): ${message}`,
      nextStep:
        "Inspect the built extension .zip manifest, version increment, and package contents before re-uploading.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (stage === "publish" && status >= 400 && status < 500) {
    const humanRequired =
      lowerMessage.includes("dashboard") ||
      lowerMessage.includes("verification") ||
      lowerMessage.includes("policy") ||
      lowerMessage.includes("privacy");
    return new CwsAdapterError({
      code: "PUBLISH_REJECTED",
      stage,
      actionRequired: humanRequired ? "human" : "agent",
      statusCode: status,
      message: `Chrome Web Store publish rejected (HTTP ${status}): ${message}`,
      nextStep: humanRequired
        ? "Review listing compliance, privacy disclosures, or pending dashboard requirements in the Chrome Developer Dashboard."
        : "Resolve the submission state conflict (e.g., upload a higher version or wait for current review) and retry publish.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  return new CwsAdapterError({
    code: "CWS_API_ERROR",
    stage,
    actionRequired: "agent",
    statusCode: status,
    message: `Chrome Web Store API error (HTTP ${status}): ${message}`,
    nextStep: "Retry the request or inspect Chrome Web Store service status.",
    details: { statusCode: status, apiStatus },
    knownSecrets,
  });
}

function wrapTransportError(
  error: unknown,
  stage: CwsLifecycleStage,
  knownSecrets: readonly string[],
): CwsAdapterError {
  if (error instanceof CwsAdapterError) {
    return error;
  }
  if (error instanceof HttpTimeoutError) {
    return new CwsAdapterError({
      code: "TIMEOUT_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Retry the Chrome Web Store request; verify network connectivity.",
      details: { url: error.url, timeoutMs: error.timeoutMs },
      knownSecrets,
      cause: error,
    });
  }
  if (error instanceof HttpNetworkError) {
    return new CwsAdapterError({
      code: "NETWORK_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep:
        "Check outbound HTTPS connectivity to chromewebstore.googleapis.com and oauth2.googleapis.com.",
      details: { url: error.url },
      knownSecrets,
      cause: error,
    });
  }
  const msg =
    error instanceof Error ? error.message : "Unexpected Chrome Web Store adapter failure.";
  return new CwsAdapterError({
    code: "CWS_API_ERROR",
    stage,
    actionRequired: "agent",
    message: msg,
    nextStep: "Inspect adapter error details and retry.",
    knownSecrets,
    cause: error,
  });
}

export async function exchangeChromeAccessToken(
  credentials: CwsAuthCredentials,
  options: {
    readonly oauthTokenUrl?: string;
    readonly scope?: string;
    readonly fetchImpl?: FetchLike;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly timeoutMs?: number;
    readonly nowMs?: () => number;
  } = {},
): Promise<CwsTokenResult> {
  const nowMs = options.nowMs ?? Date.now;
  let tokenEndpoint = options.oauthTokenUrl ?? GOOGLE_OAUTH_TOKEN_URL;
  const form = new URLSearchParams();
  let extraSecrets: string[] = [];

  if (credentials.authMode === "oauth2") {
    form.set("client_id", credentials.clientId);
    form.set("client_secret", credentials.clientSecret);
    form.set("refresh_token", credentials.refreshToken);
    form.set("grant_type", "refresh_token");
  } else {
    const serviceAccount = parseServiceAccountKey(credentials.serviceAccountJson);
    if (options.oauthTokenUrl === undefined && serviceAccount.token_uri !== undefined) {
      tokenEndpoint = serviceAccount.token_uri;
    }
    const assertion = createServiceAccountJwt(serviceAccount, {
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      nowMs: nowMs(),
      tokenUri: tokenEndpoint,
    });
    extraSecrets = [serviceAccount.private_key, assertion];
    form.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
    form.set("assertion", assertion);
  }

  const knownSecrets = collectSecretValues(credentials, extraSecrets);

  let response: Response;
  try {
    response = await fetchWithRetry(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
  } catch (error) {
    throw wrapTransportError(error, "config", knownSecrets);
  }

  const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
  if (!response.ok) {
    const errorDescription =
      parsed !== null &&
      typeof parsed === "object" &&
      "error_description" in parsed &&
      typeof parsed.error_description === "string"
        ? parsed.error_description
        : textSnippet;
    throw new CwsAdapterError({
      code: "AUTH_FAILED",
      stage: "config",
      actionRequired: "human",
      statusCode: response.status,
      message: `Google OAuth2 token exchange failed (HTTP ${response.status}): ${errorDescription || "invalid credentials"}`,
      nextStep:
        credentials.authMode === "oauth2"
          ? "Refresh or regenerate CWS_REFRESH_TOKEN and verify CWS_CLIENT_ID / CWS_CLIENT_SECRET."
          : "Verify CWS_SERVICE_ACCOUNT_JSON key validity and Chrome Web Store API access.",
      details: {
        statusCode: response.status,
        authMode: credentials.authMode,
      },
      knownSecrets,
    });
  }

  const parsedToken = GoogleOAuthTokenResponseSchema.safeParse(parsed);
  if (!parsedToken.success) {
    throw new CwsAdapterError({
      code: "AUTH_FAILED",
      stage: "config",
      actionRequired: "human",
      statusCode: response.status,
      message: "Google OAuth2 token response did not contain a valid access_token.",
      nextStep: "Verify OAuth2 token endpoint response and Chrome Web Store credentials.",
      knownSecrets,
    });
  }

  const expiresInSeconds = Math.trunc(parsedToken.data.expires_in ?? 3_600);
  const expiresAt = new Date(nowMs() + expiresInSeconds * 1_000).toISOString();

  return {
    accessToken: parsedToken.data.access_token,
    expiresInSeconds,
    tokenType: parsedToken.data.token_type ?? "Bearer",
    expiresAt,
    authMode: credentials.authMode,
  };
}

function assertValidZipBytes(bytes: Uint8Array, sourceLabel: string): void {
  if (bytes.byteLength < 22) {
    throw new CwsAdapterError({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
      message: `Chrome extension artifact "${sourceLabel}" is empty or too small to be a valid .zip archive.`,
      nextStep: "Run the extension build step and verify the output .zip archive is non-empty.",
      details: { byteLength: bytes.byteLength },
    });
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  const isPkZipHeader =
    b0 === 0x50 && b1 === 0x4b && ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06));
  if (!isPkZipHeader) {
    throw new CwsAdapterError({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
      message: `Chrome extension artifact "${sourceLabel}" does not have a valid ZIP signature.`,
      nextStep: "Ensure stores.chrome.artifactPath points to a valid packaged .zip file.",
      details: { byteLength: bytes.byteLength },
    });
  }
}

function loadPackageBytes(options: CwsUploadOptions): {
  readonly bytes: Uint8Array;
  readonly artifactPath: string | null;
} {
  if (options.packageBytes !== undefined) {
    assertValidZipBytes(options.packageBytes, options.artifactPath ?? "in-memory-package.zip");
    return {
      bytes: options.packageBytes,
      artifactPath: options.artifactPath ?? null,
    };
  }

  if (options.artifactPath === undefined || options.artifactPath.trim().length === 0) {
    throw new CwsAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: "Chrome extension artifactPath is required for :upload.",
      nextStep: "Configure stores.chrome.artifactPath or pass artifactPath/packageBytes.",
    });
  }

  if (!existsSync(options.artifactPath)) {
    throw new CwsAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: `Chrome extension package not found at "${options.artifactPath}".`,
      nextStep: "Run the Chrome extension build/zip command before deploying.",
      details: { artifactPath: options.artifactPath },
    });
  }

  const buffer = readFileSync(options.artifactPath);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  assertValidZipBytes(bytes, options.artifactPath);
  return {
    bytes,
    artifactPath: options.artifactPath,
  };
}

export function normalizeCwsStatus(params: {
  readonly publisherId: string;
  readonly extensionId: string;
  readonly raw: z.infer<typeof CwsFetchStatusResponseSchema>;
  readonly checkedAt: string;
}): CwsFetchStatusResult {
  const { publisherId, extensionId, raw, checkedAt } = params;
  const resourceName = raw.name ?? buildItemResourcePath(publisherId, extensionId);
  const publishedState = raw.publishedItemRevisionStatus?.state ?? null;
  const submittedState = raw.submittedItemRevisionStatus?.state ?? null;
  const publishedChannel = raw.publishedItemRevisionStatus?.distributionChannels?.[0];
  const submittedChannel = raw.submittedItemRevisionStatus?.distributionChannels?.[0];
  const takenDown = Boolean(raw.takenDown);
  const warned = Boolean(raw.warned);

  let normalizedStatus = "UNKNOWN";
  if (takenDown) {
    normalizedStatus = "TAKEN_DOWN";
  } else if (submittedState === "PENDING_REVIEW") {
    normalizedStatus = "PENDING_REVIEW";
  } else if (submittedState === "REJECTED") {
    normalizedStatus = "REJECTED";
  } else if (submittedState === "STAGED") {
    normalizedStatus = "STAGED";
  } else if (submittedState === "CANCELLED") {
    normalizedStatus = "CANCELLED";
  } else if (publishedState === "PUBLISHED" || publishedState === "PUBLISHED_TO_TESTERS") {
    normalizedStatus = publishedState;
  } else if (submittedState !== null) {
    normalizedStatus = submittedState;
  } else if (publishedState !== null) {
    normalizedStatus = publishedState;
  } else if (
    raw.lastAsyncUploadState === "IN_PROGRESS" ||
    raw.lastAsyncUploadState === "UPLOAD_IN_PROGRESS"
  ) {
    normalizedStatus = "UPLOAD_IN_PROGRESS";
  } else if (raw.lastAsyncUploadState === "SUCCEEDED") {
    normalizedStatus = "DRAFT";
  }

  return {
    ok: true,
    stage: "status",
    status: normalizedStatus,
    publisherId,
    extensionId,
    resourceName,
    lastAsyncUploadState: raw.lastAsyncUploadState ?? null,
    takenDown,
    warned,
    publishedState,
    publishedVersion: publishedChannel?.crxVersion ?? null,
    publishedDeployPercentage:
      publishedChannel?.deployPercentage !== undefined ? publishedChannel.deployPercentage : null,
    submittedState,
    submittedVersion: submittedChannel?.crxVersion ?? null,
    checkedAt,
  };
}

export function buildCwsPublishPayload(options: CwsPublishOptions = {}): {
  readonly requestedPublishTarget: ChromePublishTarget;
  readonly publishType: CwsPublishType;
  readonly payload: CwsPublishPayload;
  readonly warnings: readonly string[];
} {
  const requestedPublishTarget: ChromePublishTarget = options.publishTarget ?? "default";
  const publishType: CwsPublishType = options.publishType ?? "DEFAULT_PUBLISH";
  const warnings: string[] = [];

  if (requestedPublishTarget === "trustedTesters") {
    warnings.push(
      "Chrome Web Store API v2 uses Developer Dashboard visibility settings for Trusted Testers; submitting publishType=DEFAULT_PUBLISH against the item's configured visibility.",
    );
  }

  let deployInfos: readonly [{ readonly deployPercentage: number }] | undefined;
  if (options.deployPercentage !== undefined) {
    const pct = options.deployPercentage;
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
      throw new CwsAdapterError({
        code: "PUBLISH_REJECTED",
        stage: "publish",
        actionRequired: "agent",
        message: `Invalid deployPercentage (${String(pct)}). Must be an integer between 0 and 100.`,
        nextStep: "Provide an integer deployPercentage between 0 and 100.",
      });
    }
    deployInfos = [{ deployPercentage: pct }];
  }

  const payload: CwsPublishPayload = {
    publishType,
    ...(deployInfos !== undefined ? { deployInfos } : {}),
    ...(options.skipReview !== undefined ? { skipReview: options.skipReview } : {}),
  };

  return {
    requestedPublishTarget,
    publishType,
    payload,
    warnings,
  };
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface CwsV2Client {
  getAccessToken(forceRefresh?: boolean): Promise<CwsTokenResult>;
  validateAuthReadiness(): void;
  uploadPackage(options: CwsUploadOptions): Promise<CwsUploadResult>;
  fetchStatus(): Promise<CwsFetchStatusResult>;
  publishItem(options?: CwsPublishOptions): Promise<CwsPublishResult>;
}

export function createCwsV2Client(clientOptions: CwsClientOptions): CwsV2Client {
  const { credentials } = clientOptions;
  assertCwsListingIdentifiers(credentials.publisherId, credentials.extensionId, "config");

  const apiBaseUrl = normalizeBaseUrl(clientOptions.apiBaseUrl ?? CWS_API_BASE_URL);
  const nowMs = clientOptions.nowMs ?? Date.now;
  const sleep = clientOptions.sleep ?? defaultSleep;
  const itemResourcePath = buildItemResourcePath(credentials.publisherId, credentials.extensionId);

  let cachedToken: { readonly token: CwsTokenResult; readonly expiresAtMs: number } | null = null;

  function validateAuthReadiness(): void {
    assertCwsListingIdentifiers(credentials.publisherId, credentials.extensionId, "config");
    if (credentials.authMode === "service_account") {
      const parsedKey = parseServiceAccountKey(credentials.serviceAccountJson);
      // Verify RSA private key signing works offline without making network calls.
      createServiceAccountJwt(parsedKey, {
        ...(clientOptions.scope !== undefined ? { scope: clientOptions.scope } : {}),
        nowMs: nowMs(),
      });
      return;
    }

    if (
      credentials.clientId.trim().length === 0 ||
      credentials.clientSecret.trim().length === 0 ||
      credentials.refreshToken.trim().length === 0
    ) {
      throw new CwsAdapterError({
        code: "MISSING_CREDENTIALS",
        stage: "config",
        actionRequired: "human",
        message: "Incomplete Chrome Web Store OAuth2 credentials.",
        nextStep:
          "Set CWS_CLIENT_ID, CWS_CLIENT_SECRET, and CWS_REFRESH_TOKEN in .env or CI secrets.",
        knownSecrets: [credentials.clientSecret, credentials.refreshToken],
      });
    }
  }

  async function getAccessToken(forceRefresh = false): Promise<CwsTokenResult> {
    if (!forceRefresh && cachedToken !== null) {
      const remainingMs = cachedToken.expiresAtMs - nowMs();
      if (remainingMs > TOKEN_EXPIRY_SKEW_SECONDS * 1_000) {
        return cachedToken.token;
      }
    }

    const token = await exchangeChromeAccessToken(credentials, {
      ...(clientOptions.oauthTokenUrl !== undefined
        ? { oauthTokenUrl: clientOptions.oauthTokenUrl }
        : {}),
      ...(clientOptions.scope !== undefined ? { scope: clientOptions.scope } : {}),
      ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
      ...(clientOptions.sleep !== undefined ? { sleep: clientOptions.sleep } : {}),
      ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
      nowMs,
    });

    cachedToken = {
      token,
      expiresAtMs: nowMs() + token.expiresInSeconds * 1_000,
    };
    return token;
  }

  async function fetchStatusInternal(tokenValue: string): Promise<CwsFetchStatusResult> {
    const knownSecrets = collectSecretValues(credentials, [tokenValue]);
    const url = `${apiBaseUrl}/v2/${itemResourcePath}:fetchStatus`;

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
          Accept: "application/json",
        },
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, "status", knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapCwsHttpError({
        status: response.status,
        stage: "status",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedStatus = CwsFetchStatusResponseSchema.safeParse(parsed);
    if (!parsedStatus.success) {
      throw new CwsAdapterError({
        code: "CWS_API_ERROR",
        stage: "status",
        actionRequired: "agent",
        statusCode: response.status,
        message: "Chrome Web Store :fetchStatus returned an unexpected response payload.",
        nextStep: "Inspect API response format or retry :fetchStatus.",
        knownSecrets,
      });
    }

    return normalizeCwsStatus({
      publisherId: credentials.publisherId,
      extensionId: credentials.extensionId,
      raw: parsedStatus.data,
      checkedAt: new Date(nowMs()).toISOString(),
    });
  }

  async function fetchStatus(): Promise<CwsFetchStatusResult> {
    assertCwsListingIdentifiers(credentials.publisherId, credentials.extensionId, "status");
    const token = await getAccessToken();
    return fetchStatusInternal(token.accessToken);
  }

  async function uploadPackage(options: CwsUploadOptions): Promise<CwsUploadResult> {
    assertCwsListingIdentifiers(credentials.publisherId, credentials.extensionId, "upload");
    const url = `${apiBaseUrl}/upload/v2/${itemResourcePath}:upload`;
    const { bytes, artifactPath } = loadPackageBytes(options);

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "upload",
        status: "DRY_RUN_OK",
        publisherId: credentials.publisherId,
        extensionId: credentials.extensionId,
        authMode: credentials.authMode,
        crxVersion: null,
        uploadState: null,
        resourceName: itemResourcePath,
        polledAttempts: 0,
        requestPreview: {
          method: "POST",
          url,
          headers: {
            Authorization: `Bearer ${REDACTED}`,
            "Content-Type": "application/zip",
          },
          artifactPath,
          byteLength: bytes.byteLength,
        },
      };
    }

    const token = await getAccessToken();
    const knownSecrets = collectSecretValues(credentials, [token.accessToken]);

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          "Content-Type": "application/zip",
        },
        body: Buffer.from(bytes),
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, "upload", knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapCwsHttpError({
        status: response.status,
        stage: "upload",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedUpload = CwsUploadResponseSchema.safeParse(parsed);
    if (!parsedUpload.success) {
      throw new CwsAdapterError({
        code: "CWS_API_ERROR",
        stage: "upload",
        actionRequired: "agent",
        statusCode: response.status,
        message: "Chrome Web Store :upload returned an unexpected response payload.",
        nextStep: "Inspect :fetchStatus to verify whether the draft package was accepted.",
        knownSecrets,
      });
    }

    let uploadState = parsedUpload.data.uploadState ?? "SUCCEEDED";
    let polledAttempts = 0;

    if (uploadState === "FAILED") {
      throw new CwsAdapterError({
        code: "UPLOAD_FAILED",
        stage: "upload",
        actionRequired: "agent",
        statusCode: response.status,
        message: "Chrome Web Store reported uploadState=FAILED for the submitted package.",
        nextStep: "Validate manifest.json and .zip archive contents before re-uploading.",
        details: {
          uploadState,
          crxVersion: parsedUpload.data.crxVersion ?? null,
        },
        knownSecrets,
      });
    }

    const waitForUpload = options.waitForUpload ?? true;
    const isInProgress = uploadState === "IN_PROGRESS" || uploadState === "UPLOAD_IN_PROGRESS";

    if (isInProgress && waitForUpload) {
      const maxPollAttempts = Math.max(
        1,
        Math.trunc(options.maxPollAttempts ?? DEFAULT_UPLOAD_MAX_POLL_ATTEMPTS),
      );
      const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_UPLOAD_POLL_INTERVAL_MS);

      for (let attempt = 1; attempt <= maxPollAttempts; attempt += 1) {
        await sleep(pollIntervalMs);
        polledAttempts = attempt;
        const polled = await fetchStatusInternal(token.accessToken);
        if (polled.lastAsyncUploadState === "SUCCEEDED") {
          uploadState = "SUCCEEDED";
          break;
        }
        if (polled.lastAsyncUploadState === "FAILED") {
          throw new CwsAdapterError({
            code: "UPLOAD_FAILED",
            stage: "upload",
            actionRequired: "agent",
            message:
              "Asynchronous Chrome Web Store package processing failed (lastAsyncUploadState=FAILED).",
            nextStep:
              "Check package manifest/assets in the Chrome Developer Dashboard or rebuild .zip.",
            details: {
              lastAsyncUploadState: polled.lastAsyncUploadState,
              polledAttempts,
            },
            knownSecrets,
          });
        }
      }

      if (uploadState !== "SUCCEEDED") {
        throw new CwsAdapterError({
          code: "UPLOAD_TIMEOUT",
          stage: "upload",
          actionRequired: "agent",
          message: `Timed out waiting for Chrome Web Store upload processing after ${polledAttempts} poll attempts.`,
          nextStep:
            "Run `agent-fastlane status --stores chrome --json` to check upload completion.",
          details: { polledAttempts, uploadState },
          knownSecrets,
        });
      }
    }

    const finalInProgress = uploadState === "IN_PROGRESS" || uploadState === "UPLOAD_IN_PROGRESS";

    return {
      ok: true,
      dryRun: false,
      stage: "upload",
      status: finalInProgress ? "UPLOAD_IN_PROGRESS" : "UPLOADED",
      publisherId: credentials.publisherId,
      extensionId: parsedUpload.data.itemId ?? credentials.extensionId,
      authMode: credentials.authMode,
      crxVersion: parsedUpload.data.crxVersion ?? null,
      uploadState,
      resourceName: parsedUpload.data.name ?? itemResourcePath,
      polledAttempts,
    };
  }

  async function publishItem(options: CwsPublishOptions = {}): Promise<CwsPublishResult> {
    assertCwsListingIdentifiers(credentials.publisherId, credentials.extensionId, "publish");
    const url = `${apiBaseUrl}/v2/${itemResourcePath}:publish`;
    const { requestedPublishTarget, publishType, payload, warnings } =
      buildCwsPublishPayload(options);

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "publish",
        status: "DRY_RUN_OK",
        publisherId: credentials.publisherId,
        extensionId: credentials.extensionId,
        authMode: credentials.authMode,
        requestedPublishTarget,
        publishType,
        state: null,
        resourceName: itemResourcePath,
        warnings,
        requestPreview: {
          method: "POST",
          url,
          headers: {
            Authorization: `Bearer ${REDACTED}`,
            "Content-Type": "application/json",
          },
          body: payload,
        },
      };
    }

    const token = await getAccessToken();
    const knownSecrets = collectSecretValues(credentials, [token.accessToken]);

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, "publish", knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapCwsHttpError({
        status: response.status,
        stage: "publish",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedPublish = CwsPublishResponseSchema.safeParse(parsed);
    if (!parsedPublish.success) {
      throw new CwsAdapterError({
        code: "CWS_API_ERROR",
        stage: "publish",
        actionRequired: "agent",
        statusCode: response.status,
        message: "Chrome Web Store :publish returned an unexpected response payload.",
        nextStep: "Run :fetchStatus to verify whether the item entered review.",
        knownSecrets,
      });
    }

    const state = parsedPublish.data.state ?? null;

    return {
      ok: true,
      dryRun: false,
      stage: "publish",
      status: state ?? "PENDING_REVIEW",
      publisherId: credentials.publisherId,
      extensionId: parsedPublish.data.itemId ?? credentials.extensionId,
      authMode: credentials.authMode,
      requestedPublishTarget,
      publishType,
      state,
      resourceName: parsedPublish.data.name ?? itemResourcePath,
      warnings,
    };
  }

  return {
    getAccessToken,
    validateAuthReadiness,
    uploadPackage,
    fetchStatus,
    publishItem,
  };
}
