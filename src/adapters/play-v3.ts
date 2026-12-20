import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { ResolvedPlayCredentials, ValidatedEnv } from "../config/env.js";
import { resolvePlayCredentials } from "../config/env.js";
import type { PlayArtifactType, PlayReleaseStatus, PlayStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";
import type { PlayLocaleMetadata } from "../preflight/metadata.js";
import {
  createServiceAccountJwt,
  GOOGLE_OAUTH_TOKEN_URL,
  parseServiceAccountKey,
  scrubKnownSecrets,
  TOKEN_EXPIRY_SKEW_SECONDS,
} from "./cws-v2.js";

export const PLAY_API_BASE_URL = "https://androidpublisher.googleapis.com";
export const PLAY_OAUTH_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
export const PLAY_DEFAULT_LOCALE = "en-US";
export const PLAY_UPLOAD_MIN_TIMEOUT_MS = 300_000;

export type PlayLifecycleStage = "config" | "metadata" | "upload" | "publish" | "status";

export type PlayErrorCode =
  | "MISSING_CREDENTIALS"
  | "MISSING_FIRST_LISTING"
  | "INVALID_SERVICE_ACCOUNT"
  | "AUTH_FAILED"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "UPLOAD_FAILED"
  | "VERSION_CONFLICT"
  | "PUBLISH_REJECTED"
  | "RATE_LIMITED"
  | "PLAY_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

const GoogleOAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
});

const GoogleApiErrorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: z.number().optional(),
        message: z.string().optional(),
        status: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const PlayEditResponseSchema = z
  .object({
    id: z.string().min(1),
    expiryTimeSeconds: z.string().optional(),
  })
  .passthrough();

const PlayArtifactUploadResponseSchema = z
  .object({
    versionCode: z.number().int().nonnegative(),
    sha1: z.string().optional(),
    sha256: z.string().optional(),
  })
  .passthrough();

const PlayLocalizedTextSchema = z
  .object({
    language: z.string(),
    text: z.string(),
  })
  .passthrough();

const PlayTrackReleaseSchema = z
  .object({
    name: z.string().optional(),
    versionCodes: z.array(z.union([z.string(), z.number()])).optional(),
    status: z.string().optional(),
    userFraction: z.number().optional(),
    releaseNotes: z.array(PlayLocalizedTextSchema).optional(),
  })
  .passthrough();

const PlayTrackSchema = z
  .object({
    track: z.string().min(1),
    releases: z.array(PlayTrackReleaseSchema).optional(),
  })
  .passthrough();

const PlayTracksListResponseSchema = z
  .object({
    tracks: z.array(PlayTrackSchema).optional(),
  })
  .passthrough();

const PlayListingSchema = z
  .object({
    language: z.string(),
    title: z.string().optional(),
    shortDescription: z.string().optional(),
    fullDescription: z.string().optional(),
    video: z.string().optional(),
  })
  .passthrough();

const PlayListingsListResponseSchema = z
  .object({
    listings: z.array(PlayListingSchema).optional(),
  })
  .passthrough();

const PlayImageSchema = z
  .object({
    id: z.string().optional(),
    url: z.string().optional(),
    sha1: z.string().optional(),
    sha256: z.string().optional(),
  })
  .passthrough();

const PlayImagesListResponseSchema = z
  .object({
    images: z.array(PlayImageSchema).optional(),
  })
  .passthrough();

const PlayImagesUploadResponseSchema = z
  .object({
    image: PlayImageSchema.optional(),
  })
  .passthrough();

export type PlayAuthCredentials = Extract<ResolvedPlayCredentials, { readonly ok: true }>;

export interface PlayTokenResult {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  readonly tokenType: string;
  readonly expiresAt: string;
}

export type PlayReleaseNotesInput = string | Readonly<Record<string, string>>;

export interface PlayLocalizedNote {
  readonly language: string;
  readonly text: string;
}

export interface PlayUploadRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "Content-Type": "application/octet-stream";
  };
  readonly artifactPath: string | null;
  readonly artifactType: PlayArtifactType;
  readonly byteLength: number;
}

export interface PlayUploadResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "upload";
  readonly status: "UPLOADED" | "DRY_RUN_OK";
  readonly packageName: string;
  readonly artifactType: PlayArtifactType;
  readonly editId: string | null;
  readonly versionCode: number | null;
  readonly committedDraft: boolean;
  readonly requestPreview?: PlayUploadRequestPreview;
}

export interface PlayTrackPayload {
  readonly track: string;
  readonly releases: readonly [
    {
      readonly name?: string;
      readonly versionCodes: readonly string[];
      readonly status: PlayReleaseStatus;
      readonly userFraction?: number;
      readonly releaseNotes?: readonly PlayLocalizedNote[];
    },
  ];
}

export interface PlayPublishRequestPreview {
  readonly method: "PUT";
  readonly url: string;
  readonly commitUrl: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "Content-Type": "application/json";
  };
  readonly body: PlayTrackPayload;
}

export interface PlayPublishResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "publish";
  readonly status: string;
  readonly packageName: string;
  readonly editId: string;
  readonly track: string;
  readonly releaseStatus: PlayReleaseStatus;
  readonly versionCode: number;
  readonly userFraction: number | null;
  readonly releaseNotes: readonly PlayLocalizedNote[];
  readonly requestPreview?: PlayPublishRequestPreview;
}

export interface PlayTrackStatusSummary {
  readonly track: string;
  readonly status: string | null;
  readonly releaseName: string | null;
  readonly versionCodes: readonly string[];
  readonly userFraction: number | null;
}

export interface PlayFetchStatusResult {
  readonly ok: true;
  readonly stage: "status";
  readonly status: string;
  readonly packageName: string;
  readonly primaryTrack: string | null;
  readonly tracks: readonly PlayTrackStatusSummary[];
  readonly checkedAt: string;
}

export interface PlayClientOptions {
  readonly credentials: PlayAuthCredentials;
  readonly apiBaseUrl?: string;
  readonly oauthTokenUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly defaultLocale?: string;
}

export interface PlayUploadOptions {
  readonly artifactPath?: string;
  readonly packageBytes?: Uint8Array;
  readonly artifactType?: PlayArtifactType;
  readonly track?: string;
  readonly commitDraft?: boolean;
  readonly dryRun?: boolean;
}

export interface PlayPublishOptions {
  readonly editId: string;
  readonly versionCode: number;
  readonly track?: string;
  readonly releaseStatus?: PlayReleaseStatus;
  readonly userFraction?: number;
  readonly releaseName?: string;
  readonly releaseNotes?: PlayReleaseNotesInput;
  readonly defaultLocale?: string;
  readonly dryRun?: boolean;
}

export interface PlayFetchStatusOptions {
  readonly track?: string;
}

export interface PlayMetadataImageDiff {
  readonly uploaded: number;
  readonly deleted: number;
  readonly unchanged: number;
}

export interface PlayMetadataLocaleDiff {
  readonly locale: string;
  readonly listingAction: "create" | "update" | "unchanged" | "planned";
  readonly changedFields: readonly string[];
  readonly images: Readonly<Record<string, PlayMetadataImageDiff>>;
}

export interface PlayMetadataSyncOptions {
  readonly locales: readonly PlayLocaleMetadata[];
  readonly editId?: string;
  readonly commit?: boolean;
  readonly dryRun?: boolean;
}

export interface PlayMetadataSyncResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "metadata";
  readonly status: "METADATA_SYNCED" | "DRY_RUN_OK";
  readonly packageName: string;
  readonly editId: string | null;
  readonly committed: boolean;
  readonly localesUpdated: number;
  readonly imagesUploaded: number;
  readonly imagesDeleted: number;
  readonly diffs: readonly PlayMetadataLocaleDiff[];
}

const REDACTED = "[REDACTED]";

function scrubPlayDetails(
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

export class PlayAdapterError extends Error {
  readonly code: PlayErrorCode;
  readonly stage: PlayLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly statusCode: number | null;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;

  constructor(params: {
    readonly code: PlayErrorCode;
    readonly stage: PlayLifecycleStage;
    readonly actionRequired: ActionRequired;
    readonly message: string;
    readonly nextStep: string;
    readonly statusCode?: number | null;
    readonly details?: Record<string, unknown>;
    readonly knownSecrets?: readonly string[];
    readonly cause?: unknown;
  }) {
    const knownSecrets = params.knownSecrets ?? [];
    super(scrubKnownSecrets(params.message, knownSecrets));
    this.name = "PlayAdapterError";
    this.code = params.code;
    this.stage = params.stage;
    this.actionRequired = params.actionRequired;
    this.statusCode = params.statusCode ?? null;
    this.nextStep = scrubKnownSecrets(params.nextStep, knownSecrets);
    this.details = scrubPlayDetails(params.details ?? {}, knownSecrets);
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }
}

export function assertPlayCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: PlayStoreConfig,
  stage: PlayLifecycleStage = "config",
): PlayAuthCredentials {
  const resolved = resolvePlayCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new PlayAdapterError({
      code: resolved.errorCode,
      stage,
      actionRequired: resolved.actionRequired,
      message: `Missing Google Play credentials: ${resolved.missingKeys.join(", ")}.`,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    });
  }
  return resolved;
}

export function normalizePlayReleaseNotes(
  input: PlayReleaseNotesInput | undefined,
  defaultLocale: string = PLAY_DEFAULT_LOCALE,
): readonly PlayLocalizedNote[] {
  if (input === undefined) {
    return [];
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? [{ language: defaultLocale, text: trimmed }] : [];
  }

  const notes: PlayLocalizedNote[] = [];
  for (const [language, text] of Object.entries(input)) {
    const trimmedLang = language.trim();
    const trimmedText = text.trim();
    if (trimmedLang.length > 0 && trimmedText.length > 0) {
      notes.push({ language: trimmedLang, text: trimmedText });
    }
  }
  return notes;
}

export function normalizePlayStatus(rawStatus: string | undefined): string {
  switch (rawStatus) {
    case "completed":
      return "PUBLISHED";
    case "inProgress":
      return "IN_PROGRESS";
    case "draft":
      return "DRAFT";
    case "halted":
      return "HALTED";
    default:
      return rawStatus ? rawStatus.toUpperCase() : "UNKNOWN";
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertValidMobileZip(
  bytes: Uint8Array,
  sourceLabel: string,
  artifactType: PlayArtifactType,
): void {
  if (bytes.byteLength < 22) {
    throw new PlayAdapterError({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
      message: `Google Play ${artifactType.toUpperCase()} artifact "${sourceLabel}" is empty or too small.`,
      nextStep: `Run the Android build step and verify the output .${artifactType} package is non-empty.`,
      details: { byteLength: bytes.byteLength, artifactType },
    });
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  const isPkZip =
    b0 === 0x50 && b1 === 0x4b && ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06));
  if (!isPkZip) {
    throw new PlayAdapterError({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
      message: `Google Play artifact "${sourceLabel}" does not have a valid ZIP signature.`,
      nextStep: `Ensure stores.play.artifactPath points to a valid .${artifactType} archive.`,
      details: { byteLength: bytes.byteLength, artifactType },
    });
  }
}

function loadPlayArtifactBytes(
  options: PlayUploadOptions,
  artifactType: PlayArtifactType,
): { readonly bytes: Uint8Array; readonly artifactPath: string | null } {
  if (options.packageBytes !== undefined) {
    assertValidMobileZip(
      options.packageBytes,
      options.artifactPath ?? `in-memory-app.${artifactType}`,
      artifactType,
    );
    return {
      bytes: options.packageBytes,
      artifactPath: options.artifactPath ?? null,
    };
  }

  if (options.artifactPath === undefined || options.artifactPath.trim().length === 0) {
    throw new PlayAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: "Google Play artifactPath is required for upload.",
      nextStep: "Configure stores.play.artifactPath or pass artifactPath/packageBytes.",
    });
  }

  if (!existsSync(options.artifactPath)) {
    throw new PlayAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: `Google Play ${artifactType.toUpperCase()} artifact not found at "${options.artifactPath}".`,
      nextStep: "Run the Android release build command before deploying to Google Play.",
      details: { artifactPath: options.artifactPath, artifactType },
    });
  }

  const buffer = readFileSync(options.artifactPath);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  assertValidMobileZip(bytes, options.artifactPath, artifactType);
  return {
    bytes,
    artifactPath: options.artifactPath,
  };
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
  const scrubbed = scrubKnownSecrets(rawText, knownSecrets);
  try {
    return {
      parsed: JSON.parse(rawText) as unknown,
      textSnippet: scrubbed.slice(0, 500),
    };
  } catch {
    return {
      parsed: null,
      textSnippet: scrubbed.slice(0, 500),
    };
  }
}

function extractPlayErrorInfo(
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
    message: textSnippet || "Google Play Android Publisher API request failed.",
    apiStatus: null,
  };
}

function mapPlayHttpError(params: {
  readonly status: number;
  readonly stage: PlayLifecycleStage;
  readonly parsedBody: unknown | null;
  readonly textSnippet: string;
  readonly knownSecrets: readonly string[];
}): PlayAdapterError {
  const { status, stage, parsedBody, textSnippet, knownSecrets } = params;
  const { message, apiStatus } = extractPlayErrorInfo(parsedBody, textSnippet, knownSecrets);
  const lower = message.toLowerCase();

  if (status === 401) {
    return new PlayAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `Google Play authentication failed (HTTP 401): ${message}`,
      nextStep: "Verify PLAY_SERVICE_ACCOUNT_JSON validity and Google Play Console API access.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 403) {
    return new PlayAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `Google Play access forbidden (HTTP 403): ${message}`,
      nextStep:
        "Grant the Service Account email Release Manager / Admin permissions in Google Play Console.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 404) {
    return new PlayAdapterError({
      code: "MISSING_FIRST_LISTING",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `Google Play application not found (HTTP 404): ${message}`,
      nextStep:
        "Upload the very first .aab/.apk manually in Google Play Console to register the packageName before using Android Publisher API v3.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (status === 429) {
    return new PlayAdapterError({
      code: "RATE_LIMITED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `Google Play API rate limit exceeded (HTTP 429): ${message}`,
      nextStep: "Wait briefly and retry the Google Play API request.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (
    status === 409 ||
    (status >= 400 &&
      status < 500 &&
      (lower.includes("version code") || lower.includes("already been used")))
  ) {
    return new PlayAdapterError({
      code: "VERSION_CONFLICT",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `Google Play versionCode conflict (HTTP ${status}): ${message}`,
      nextStep:
        "Increment Android versionCode in build.gradle(.kts), rebuild the .aab/.apk, and retry.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (stage === "upload" && status >= 400 && status < 500) {
    return new PlayAdapterError({
      code: "UPLOAD_FAILED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `Google Play artifact upload rejected (HTTP ${status}): ${message}`,
      nextStep: "Inspect signing key, packageName, and bundle structure before re-uploading.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  if (stage === "publish" && status >= 400 && status < 500) {
    const humanRequired =
      lower.includes("policy") || lower.includes("declaration") || lower.includes("verification");
    return new PlayAdapterError({
      code: "PUBLISH_REJECTED",
      stage,
      actionRequired: humanRequired ? "human" : "agent",
      statusCode: status,
      message: `Google Play track release rejected (HTTP ${status}): ${message}`,
      nextStep: humanRequired
        ? "Complete pending Play Console store listing, data safety, or declaration requirements."
        : "Fix the track release parameters (status, userFraction, versionCodes) and retry.",
      details: { statusCode: status, apiStatus },
      knownSecrets,
    });
  }

  return new PlayAdapterError({
    code: "PLAY_API_ERROR",
    stage,
    actionRequired: "agent",
    statusCode: status,
    message: `Google Play API error (HTTP ${status}): ${message}`,
    nextStep: "Retry the request or inspect Google Play Console status.",
    details: { statusCode: status, apiStatus },
    knownSecrets,
  });
}

function wrapPlayTransportError(
  error: unknown,
  stage: PlayLifecycleStage,
  knownSecrets: readonly string[],
): PlayAdapterError {
  if (error instanceof PlayAdapterError) {
    return error;
  }
  if (error instanceof HttpTimeoutError) {
    return new PlayAdapterError({
      code: "TIMEOUT_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Retry the Google Play request; verify network connectivity.",
      details: { url: error.url, timeoutMs: error.timeoutMs },
      knownSecrets,
      cause: error,
    });
  }
  if (error instanceof HttpNetworkError) {
    return new PlayAdapterError({
      code: "NETWORK_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Check outbound HTTPS connectivity to androidpublisher.googleapis.com.",
      details: { url: error.url },
      knownSecrets,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : "Unexpected Google Play adapter error.";
  return new PlayAdapterError({
    code: "PLAY_API_ERROR",
    stage,
    actionRequired: "agent",
    message,
    nextStep: "Inspect Google Play adapter error details and retry.",
    knownSecrets,
    cause: error,
  });
}

export async function exchangePlayAccessToken(
  credentials: PlayAuthCredentials,
  options: {
    readonly oauthTokenUrl?: string;
    readonly fetchImpl?: FetchLike;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly timeoutMs?: number;
    readonly nowMs?: () => number;
  } = {},
): Promise<PlayTokenResult> {
  const nowMs = options.nowMs ?? Date.now;
  let serviceAccount: ReturnType<typeof parseServiceAccountKey>;
  try {
    serviceAccount = parseServiceAccountKey(credentials.serviceAccountJson);
  } catch (error) {
    throw new PlayAdapterError({
      code: "INVALID_SERVICE_ACCOUNT",
      stage: "config",
      actionRequired: "human",
      message:
        error instanceof Error
          ? error.message
          : "Invalid PLAY_SERVICE_ACCOUNT_JSON payload or file path.",
      nextStep: "Provide a valid Google Service Account JSON key in PLAY_SERVICE_ACCOUNT_JSON.",
      knownSecrets: [credentials.serviceAccountJson],
      cause: error,
    });
  }

  const tokenEndpoint = options.oauthTokenUrl ?? serviceAccount.token_uri ?? GOOGLE_OAUTH_TOKEN_URL;

  let assertion: string;
  try {
    assertion = createServiceAccountJwt(serviceAccount, {
      scope: PLAY_OAUTH_SCOPE,
      nowMs: nowMs(),
      tokenUri: tokenEndpoint,
    });
  } catch (error) {
    throw new PlayAdapterError({
      code: "INVALID_SERVICE_ACCOUNT",
      stage: "config",
      actionRequired: "human",
      message: "Failed to sign Google Play Service Account RS256 JWT.",
      nextStep: "Ensure PLAY_SERVICE_ACCOUNT_JSON contains a valid RSA private_key.",
      knownSecrets: [credentials.serviceAccountJson, serviceAccount.private_key],
      cause: error,
    });
  }

  const knownSecrets = [credentials.serviceAccountJson, serviceAccount.private_key, assertion];
  const form = new URLSearchParams();
  form.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
  form.set("assertion", assertion);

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
    throw wrapPlayTransportError(error, "config", knownSecrets);
  }

  const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
  if (!response.ok) {
    throw new PlayAdapterError({
      code: "AUTH_FAILED",
      stage: "config",
      actionRequired: "human",
      statusCode: response.status,
      message: `Google Play OAuth2 token exchange failed (HTTP ${response.status}): ${textSnippet || "invalid credentials"}`,
      nextStep: "Verify PLAY_SERVICE_ACCOUNT_JSON key validity and Google Play API access.",
      knownSecrets,
    });
  }

  const parsedToken = GoogleOAuthTokenResponseSchema.safeParse(parsed);
  if (!parsedToken.success) {
    throw new PlayAdapterError({
      code: "AUTH_FAILED",
      stage: "config",
      actionRequired: "human",
      statusCode: response.status,
      message: "Google OAuth2 token response did not contain a valid access_token.",
      nextStep: "Verify Google OAuth2 token endpoint response for PLAY_SERVICE_ACCOUNT_JSON.",
      knownSecrets,
    });
  }

  const expiresInSeconds = Math.trunc(parsedToken.data.expires_in ?? 3_600);
  return {
    accessToken: parsedToken.data.access_token,
    expiresInSeconds,
    tokenType: parsedToken.data.token_type ?? "Bearer",
    expiresAt: new Date(nowMs() + expiresInSeconds * 1_000).toISOString(),
  };
}

export function buildPlayTrackPayload(params: {
  readonly track: string;
  readonly versionCode: number;
  readonly releaseStatus: PlayReleaseStatus;
  readonly userFraction?: number;
  readonly releaseName?: string;
  readonly releaseNotes?: readonly PlayLocalizedNote[];
}): PlayTrackPayload {
  const { track, versionCode, releaseStatus, userFraction, releaseName, releaseNotes } = params;

  if (userFraction !== undefined) {
    if (!Number.isFinite(userFraction) || userFraction <= 0 || userFraction > 1) {
      throw new PlayAdapterError({
        code: "PUBLISH_REJECTED",
        stage: "publish",
        actionRequired: "agent",
        message: `Invalid userFraction (${String(userFraction)}). Expected a fraction between 0 (exclusive) and 1 (inclusive).`,
        nextStep: "Set userFraction between 0.01 and 1.0 (or --deploy-percentage 1-100).",
      });
    }
  }

  const effectiveStatus: PlayReleaseStatus =
    userFraction !== undefined && userFraction < 1 && releaseStatus === "completed"
      ? "inProgress"
      : releaseStatus;

  return {
    track,
    releases: [
      {
        ...(releaseName !== undefined && releaseName.trim().length > 0
          ? { name: releaseName.trim() }
          : {}),
        versionCodes: [String(versionCode)],
        status: effectiveStatus,
        ...(effectiveStatus === "inProgress" && userFraction !== undefined ? { userFraction } : {}),
        ...(releaseNotes !== undefined && releaseNotes.length > 0 ? { releaseNotes } : {}),
      },
    ],
  };
}

export interface PlayV3Client {
  getAccessToken(forceRefresh?: boolean): Promise<PlayTokenResult>;
  validateAuthReadiness(): void;
  uploadPackage(options: PlayUploadOptions): Promise<PlayUploadResult>;
  publishTrack(options: PlayPublishOptions): Promise<PlayPublishResult>;
  syncMetadata(options: PlayMetadataSyncOptions): Promise<PlayMetadataSyncResult>;
  fetchStatus(options?: PlayFetchStatusOptions): Promise<PlayFetchStatusResult>;
}

export function createPlayV3Client(clientOptions: PlayClientOptions): PlayV3Client {
  const { credentials } = clientOptions;
  const apiBaseUrl = normalizeBaseUrl(clientOptions.apiBaseUrl ?? PLAY_API_BASE_URL);
  const nowMs = clientOptions.nowMs ?? Date.now;
  const sleep = clientOptions.sleep ?? defaultSleep;
  const defaultLocale = clientOptions.defaultLocale ?? PLAY_DEFAULT_LOCALE;
  const encodedPkg = encodeURIComponent(credentials.packageName);

  let cachedToken: { readonly token: PlayTokenResult; readonly expiresAtMs: number } | null = null;

  function validateAuthReadiness(): void {
    try {
      const parsedKey = parseServiceAccountKey(credentials.serviceAccountJson);
      createServiceAccountJwt(parsedKey, {
        scope: PLAY_OAUTH_SCOPE,
        nowMs: nowMs(),
      });
    } catch (error) {
      if (error instanceof PlayAdapterError) {
        throw error;
      }
      throw new PlayAdapterError({
        code: "INVALID_SERVICE_ACCOUNT",
        stage: "config",
        actionRequired: "human",
        message:
          error instanceof Error
            ? error.message
            : "PLAY_SERVICE_ACCOUNT_JSON is invalid or cannot sign RS256 JWTs.",
        nextStep:
          "Provide a valid Google Service Account JSON payload or path in PLAY_SERVICE_ACCOUNT_JSON.",
        knownSecrets: [credentials.serviceAccountJson],
        cause: error,
      });
    }
  }

  async function getAccessToken(forceRefresh = false): Promise<PlayTokenResult> {
    if (!forceRefresh && cachedToken !== null) {
      const remainingMs = cachedToken.expiresAtMs - nowMs();
      if (remainingMs > TOKEN_EXPIRY_SKEW_SECONDS * 1_000) {
        return cachedToken.token;
      }
    }

    const token = await exchangePlayAccessToken(credentials, {
      ...(clientOptions.oauthTokenUrl !== undefined
        ? { oauthTokenUrl: clientOptions.oauthTokenUrl }
        : {}),
      ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
      sleep,
      ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
      nowMs,
    });

    cachedToken = {
      token,
      expiresAtMs: nowMs() + token.expiresInSeconds * 1_000,
    };
    return token;
  }

  async function createEdit(tokenValue: string, stage: PlayLifecycleStage): Promise<string> {
    const knownSecrets = [credentials.serviceAccountJson, tokenValue];
    const url = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits`;
    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapPlayTransportError(error, stage, knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapPlayHttpError({
        status: response.status,
        stage,
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedEdit = PlayEditResponseSchema.safeParse(parsed);
    if (!parsedEdit.success) {
      throw new PlayAdapterError({
        code: "PLAY_API_ERROR",
        stage,
        actionRequired: "agent",
        statusCode: response.status,
        message: "Google Play edits.insert returned an unexpected response payload.",
        nextStep: "Inspect Google Play API response format and retry.",
        knownSecrets,
      });
    }

    return parsedEdit.data.id;
  }

  async function deleteEditBestEffort(tokenValue: string, editId: string): Promise<void> {
    const url = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodeURIComponent(editId)}`;
    try {
      const response = await fetchWithRetry(url, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
        },
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // Best-effort cleanup of abandoned Play edit
    }
  }

  async function putTrackAndCommit(params: {
    readonly tokenValue: string;
    readonly editId: string;
    readonly payload: PlayTrackPayload;
    readonly stage: PlayLifecycleStage;
  }): Promise<void> {
    const { tokenValue, editId, payload, stage } = params;
    const knownSecrets = [credentials.serviceAccountJson, tokenValue];
    const encodedEdit = encodeURIComponent(editId);
    const trackUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(payload.track)}`;

    let trackResponse: Response;
    try {
      trackResponse = await fetchWithRetry(trackUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapPlayTransportError(error, stage, knownSecrets);
    }

    const trackRead = await safeReadJsonOrText(trackResponse, knownSecrets);
    if (!trackResponse.ok) {
      throw mapPlayHttpError({
        status: trackResponse.status,
        stage,
        parsedBody: trackRead.parsed,
        textSnippet: trackRead.textSnippet,
        knownSecrets,
      });
    }

    const commitUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}:commit`;
    let commitResponse: Response;
    try {
      commitResponse = await fetchWithRetry(commitUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenValue}`,
          Accept: "application/json",
        },
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapPlayTransportError(error, stage, knownSecrets);
    }

    const commitRead = await safeReadJsonOrText(commitResponse, knownSecrets);
    if (!commitResponse.ok) {
      throw mapPlayHttpError({
        status: commitResponse.status,
        stage,
        parsedBody: commitRead.parsed,
        textSnippet: commitRead.textSnippet,
        knownSecrets,
      });
    }
  }

  async function uploadPackage(options: PlayUploadOptions): Promise<PlayUploadResult> {
    const artifactType: PlayArtifactType = options.artifactType ?? "aab";
    const { bytes, artifactPath } = loadPlayArtifactBytes(options, artifactType);
    const resource = artifactType === "aab" ? "bundles" : "apks";
    const previewUrl = `${apiBaseUrl}/upload/androidpublisher/v3/applications/${encodedPkg}/edits/{editId}/${resource}?uploadType=media`;

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "upload",
        status: "DRY_RUN_OK",
        packageName: credentials.packageName,
        artifactType,
        editId: null,
        versionCode: null,
        committedDraft: false,
        requestPreview: {
          method: "POST",
          url: previewUrl,
          headers: {
            Authorization: `Bearer ${REDACTED}`,
            "Content-Type": "application/octet-stream",
          },
          artifactPath,
          artifactType,
          byteLength: bytes.byteLength,
        },
      };
    }

    const token = await getAccessToken();
    const knownSecrets = [credentials.serviceAccountJson, token.accessToken];
    const editId = await createEdit(token.accessToken, "upload");
    const uploadUrl = `${apiBaseUrl}/upload/androidpublisher/v3/applications/${encodedPkg}/edits/${encodeURIComponent(editId)}/${resource}?uploadType=media`;
    const uploadTimeoutMs = Math.max(
      clientOptions.timeoutMs ?? PLAY_UPLOAD_MIN_TIMEOUT_MS,
      PLAY_UPLOAD_MIN_TIMEOUT_MS,
    );

    try {
      let response: Response;
      try {
        response = await fetchWithRetry(uploadUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            "Content-Type": "application/octet-stream",
            Accept: "application/json",
          },
          body: Buffer.from(bytes),
          timeoutMs: uploadTimeoutMs,
          ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
          sleep,
        });
      } catch (error) {
        throw wrapPlayTransportError(error, "upload", knownSecrets);
      }

      const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
      if (!response.ok) {
        throw mapPlayHttpError({
          status: response.status,
          stage: "upload",
          parsedBody: parsed,
          textSnippet,
          knownSecrets,
        });
      }

      const parsedArtifact = PlayArtifactUploadResponseSchema.safeParse(parsed);
      if (!parsedArtifact.success) {
        throw new PlayAdapterError({
          code: "PLAY_API_ERROR",
          stage: "upload",
          actionRequired: "agent",
          statusCode: response.status,
          message: `Google Play ${resource}.upload returned an unexpected response payload.`,
          nextStep: "Inspect Google Play API response and retry upload.",
          knownSecrets,
        });
      }

      const versionCode = parsedArtifact.data.versionCode;
      const commitDraft = options.commitDraft ?? false;
      if (commitDraft) {
        const draftPayload = buildPlayTrackPayload({
          track: options.track ?? "internal",
          versionCode,
          releaseStatus: "draft",
        });
        await putTrackAndCommit({
          tokenValue: token.accessToken,
          editId,
          payload: draftPayload,
          stage: "upload",
        });
      }

      return {
        ok: true,
        dryRun: false,
        stage: "upload",
        status: "UPLOADED",
        packageName: credentials.packageName,
        artifactType,
        editId,
        versionCode,
        committedDraft: commitDraft,
      };
    } catch (error) {
      await deleteEditBestEffort(token.accessToken, editId);
      throw error;
    }
  }

  async function publishTrack(options: PlayPublishOptions): Promise<PlayPublishResult> {
    const track = options.track ?? "internal";
    const releaseStatus: PlayReleaseStatus = options.releaseStatus ?? "completed";
    const releaseNotes = normalizePlayReleaseNotes(
      options.releaseNotes,
      options.defaultLocale ?? defaultLocale,
    );
    const payload = buildPlayTrackPayload({
      track,
      versionCode: options.versionCode,
      releaseStatus,
      ...(options.userFraction !== undefined ? { userFraction: options.userFraction } : {}),
      ...(options.releaseName !== undefined ? { releaseName: options.releaseName } : {}),
      releaseNotes,
    });

    const encodedEdit = encodeURIComponent(options.editId);
    const trackUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`;
    const commitUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}:commit`;
    const effectiveStatus = payload.releases[0].status;

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "publish",
        status: "DRY_RUN_OK",
        packageName: credentials.packageName,
        editId: options.editId,
        track,
        releaseStatus: effectiveStatus,
        versionCode: options.versionCode,
        userFraction: payload.releases[0].userFraction ?? null,
        releaseNotes,
        requestPreview: {
          method: "PUT",
          url: trackUrl,
          commitUrl,
          headers: {
            Authorization: `Bearer ${REDACTED}`,
            "Content-Type": "application/json",
          },
          body: payload,
        },
      };
    }

    const token = await getAccessToken();
    try {
      await putTrackAndCommit({
        tokenValue: token.accessToken,
        editId: options.editId,
        payload,
        stage: "publish",
      });
    } catch (error) {
      await deleteEditBestEffort(token.accessToken, options.editId);
      throw error;
    }

    return {
      ok: true,
      dryRun: false,
      stage: "publish",
      status: normalizePlayStatus(effectiveStatus),
      packageName: credentials.packageName,
      editId: options.editId,
      track,
      releaseStatus: effectiveStatus,
      versionCode: options.versionCode,
      userFraction: payload.releases[0].userFraction ?? null,
      releaseNotes,
    };
  }

  async function fetchStatus(options: PlayFetchStatusOptions = {}): Promise<PlayFetchStatusResult> {
    const token = await getAccessToken();
    const knownSecrets = [credentials.serviceAccountJson, token.accessToken];
    const editId = await createEdit(token.accessToken, "status");
    const tracksUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodeURIComponent(editId)}/tracks`;

    try {
      let response: Response;
      try {
        response = await fetchWithRetry(tracksUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            Accept: "application/json",
          },
          ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
          ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
          sleep,
        });
      } catch (error) {
        throw wrapPlayTransportError(error, "status", knownSecrets);
      }

      const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
      if (!response.ok) {
        throw mapPlayHttpError({
          status: response.status,
          stage: "status",
          parsedBody: parsed,
          textSnippet,
          knownSecrets,
        });
      }

      const parsedTracks = PlayTracksListResponseSchema.safeParse(parsed);
      if (!parsedTracks.success) {
        throw new PlayAdapterError({
          code: "PLAY_API_ERROR",
          stage: "status",
          actionRequired: "agent",
          statusCode: response.status,
          message: "Google Play tracks.list returned an unexpected response payload.",
          nextStep: "Inspect Google Play API response format and retry.",
          knownSecrets,
        });
      }

      const tracks: PlayTrackStatusSummary[] = (parsedTracks.data.tracks ?? []).map((entry) => {
        const latest = entry.releases?.[0];
        return {
          track: entry.track,
          status: latest?.status ?? null,
          releaseName: latest?.name ?? null,
          versionCodes: (latest?.versionCodes ?? []).map((code) => String(code)),
          userFraction: latest?.userFraction ?? null,
        };
      });

      const preferredOrder = options.track
        ? [options.track, "production", "beta", "alpha", "internal"]
        : ["production", "beta", "alpha", "internal"];
      const primary =
        preferredOrder
          .map((name) => tracks.find((t) => t.track === name && t.status !== null))
          .find((entry) => entry !== undefined) ??
        tracks.find((t) => t.status !== null) ??
        tracks[0];

      return {
        ok: true,
        stage: "status",
        status: normalizePlayStatus(primary?.status ?? undefined),
        packageName: credentials.packageName,
        primaryTrack: primary?.track ?? null,
        tracks,
        checkedAt: new Date(nowMs()).toISOString(),
      };
    } finally {
      await deleteEditBestEffort(token.accessToken, editId);
    }
  }

  async function syncMetadata(options: PlayMetadataSyncOptions): Promise<PlayMetadataSyncResult> {
    if (options.dryRun) {
      validateAuthReadiness();
      const diffs: PlayMetadataLocaleDiff[] = options.locales.map((loc) => {
        const changedFields: string[] = [];
        if (loc.title !== undefined) changedFields.push("title");
        if (loc.shortDescription !== undefined) changedFields.push("shortDescription");
        if (loc.fullDescription !== undefined) changedFields.push("fullDescription");
        if (loc.video !== undefined) changedFields.push("video");
        const images: Record<string, PlayMetadataImageDiff> = {};
        for (const [imageType, assets] of Object.entries(loc.images)) {
          images[imageType] = {
            uploaded: assets.length,
            deleted: 0,
            unchanged: 0,
          };
        }
        return {
          locale: loc.locale,
          listingAction: "planned",
          changedFields,
          images,
        };
      });

      const imagesUploaded = diffs.reduce(
        (acc, diff) =>
          acc + Object.values(diff.images).reduce((sum, item) => sum + item.uploaded, 0),
        0,
      );

      return {
        ok: true,
        dryRun: true,
        stage: "metadata",
        status: "DRY_RUN_OK",
        packageName: credentials.packageName,
        editId: options.editId ?? null,
        committed: false,
        localesUpdated: diffs.filter((d) => d.changedFields.length > 0).length,
        imagesUploaded,
        imagesDeleted: 0,
        diffs,
      };
    }

    const token = await getAccessToken();
    const knownSecrets = [credentials.serviceAccountJson, token.accessToken];
    const ownsEdit = options.editId === undefined;
    const editId = options.editId ?? (await createEdit(token.accessToken, "metadata"));
    const shouldCommit = options.commit ?? ownsEdit;
    const encodedEdit = encodeURIComponent(editId);

    let committed = false;
    try {
      const listingsUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/listings`;
      let listingsRes: Response;
      try {
        listingsRes = await fetchWithRetry(listingsUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            Accept: "application/json",
          },
          ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
          ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
          sleep,
        });
      } catch (error) {
        throw wrapPlayTransportError(error, "metadata", knownSecrets);
      }

      const listingsRead = await safeReadJsonOrText(listingsRes, knownSecrets);
      if (!listingsRes.ok) {
        throw mapPlayHttpError({
          status: listingsRes.status,
          stage: "metadata",
          parsedBody: listingsRead.parsed,
          textSnippet: listingsRead.textSnippet,
          knownSecrets,
        });
      }

      const parsedListings = PlayListingsListResponseSchema.safeParse(listingsRead.parsed);
      if (!parsedListings.success) {
        throw new PlayAdapterError({
          code: "PLAY_API_ERROR",
          stage: "metadata",
          actionRequired: "agent",
          statusCode: listingsRes.status,
          message: "Google Play edits.listings.list returned an unexpected response payload.",
          nextStep: "Inspect Google Play API response format and retry.",
          knownSecrets,
        });
      }

      const remoteListings = new Map(
        (parsedListings.data.listings ?? []).map((item) => [item.language, item]),
      );

      const diffs: PlayMetadataLocaleDiff[] = [];
      let localesUpdated = 0;
      let totalImagesUploaded = 0;
      let totalImagesDeleted = 0;

      for (const localeMeta of options.locales) {
        const remote = remoteListings.get(localeMeta.locale);
        const changedFields: string[] = [];
        const payload: Record<string, string> = {
          language: localeMeta.locale,
        };

        const fieldPairs = [
          ["title", localeMeta.title, remote?.title],
          ["shortDescription", localeMeta.shortDescription, remote?.shortDescription],
          ["fullDescription", localeMeta.fullDescription, remote?.fullDescription],
          ["video", localeMeta.video, remote?.video],
        ] as const;

        for (const [key, localVal, remoteVal] of fieldPairs) {
          if (localVal !== undefined) {
            payload[key] = localVal;
            if (localVal !== (remoteVal ?? undefined)) {
              changedFields.push(key);
            }
          } else if (remoteVal !== undefined) {
            payload[key] = remoteVal;
          }
        }

        let listingAction: PlayMetadataLocaleDiff["listingAction"] = "unchanged";
        if (changedFields.length > 0) {
          listingAction = remote === undefined ? "create" : "update";
          const putListingUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/listings/${encodeURIComponent(localeMeta.locale)}`;
          let putRes: Response;
          try {
            putRes = await fetchWithRetry(putListingUrl, {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${token.accessToken}`,
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify(payload),
              ...(clientOptions.timeoutMs !== undefined
                ? { timeoutMs: clientOptions.timeoutMs }
                : {}),
              ...(clientOptions.fetchImpl !== undefined
                ? { fetchImpl: clientOptions.fetchImpl }
                : {}),
              sleep,
            });
          } catch (error) {
            throw wrapPlayTransportError(error, "metadata", knownSecrets);
          }

          const putRead = await safeReadJsonOrText(putRes, knownSecrets);
          if (!putRes.ok) {
            throw mapPlayHttpError({
              status: putRes.status,
              stage: "metadata",
              parsedBody: putRead.parsed,
              textSnippet: putRead.textSnippet,
              knownSecrets,
            });
          }
          localesUpdated += 1;
        }

        const imageDiffs: Record<string, PlayMetadataImageDiff> = {};
        for (const [imageType, localAssets] of Object.entries(localeMeta.images)) {
          const imagesUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/listings/${encodeURIComponent(localeMeta.locale)}/${encodeURIComponent(imageType)}`;
          let listImgRes: Response;
          try {
            listImgRes = await fetchWithRetry(imagesUrl, {
              method: "GET",
              headers: {
                Authorization: `Bearer ${token.accessToken}`,
                Accept: "application/json",
              },
              ...(clientOptions.timeoutMs !== undefined
                ? { timeoutMs: clientOptions.timeoutMs }
                : {}),
              ...(clientOptions.fetchImpl !== undefined
                ? { fetchImpl: clientOptions.fetchImpl }
                : {}),
              sleep,
            });
          } catch (error) {
            throw wrapPlayTransportError(error, "metadata", knownSecrets);
          }

          const listImgRead = await safeReadJsonOrText(listImgRes, knownSecrets);
          if (!listImgRes.ok) {
            throw mapPlayHttpError({
              status: listImgRes.status,
              stage: "metadata",
              parsedBody: listImgRead.parsed,
              textSnippet: listImgRead.textSnippet,
              knownSecrets,
            });
          }

          const parsedImages = PlayImagesListResponseSchema.safeParse(listImgRead.parsed);
          if (!parsedImages.success) {
            throw new PlayAdapterError({
              code: "PLAY_API_ERROR",
              stage: "metadata",
              actionRequired: "agent",
              statusCode: listImgRes.status,
              message: "Google Play edits.images.list returned an unexpected response payload.",
              nextStep: "Inspect Google Play API response format and retry.",
              knownSecrets,
            });
          }

          const remoteImages = parsedImages.data.images ?? [];
          const localHashes = new Set(localAssets.map((a) => a.info.sha256));
          const remoteHashes = new Set(
            remoteImages.map((img) => img.sha256).filter((h): h is string => h !== undefined),
          );

          let deleted = 0;
          let uploaded = 0;
          let unchanged = 0;

          const staleImages = remoteImages.filter(
            (img) =>
              img.id !== undefined && (img.sha256 === undefined || !localHashes.has(img.sha256)),
          );
          for (const stale of staleImages) {
            if (stale.id === undefined) continue;
            const deleteUrl = `${imagesUrl}/${encodeURIComponent(stale.id)}`;
            let delRes: Response;
            try {
              delRes = await fetchWithRetry(deleteUrl, {
                method: "DELETE",
                headers: {
                  Authorization: `Bearer ${token.accessToken}`,
                },
                ...(clientOptions.timeoutMs !== undefined
                  ? { timeoutMs: clientOptions.timeoutMs }
                  : {}),
                ...(clientOptions.fetchImpl !== undefined
                  ? { fetchImpl: clientOptions.fetchImpl }
                  : {}),
                sleep,
              });
            } catch (error) {
              throw wrapPlayTransportError(error, "metadata", knownSecrets);
            }
            const delRead = await safeReadJsonOrText(delRes, knownSecrets);
            if (!delRes.ok) {
              throw mapPlayHttpError({
                status: delRes.status,
                stage: "metadata",
                parsedBody: delRead.parsed,
                textSnippet: delRead.textSnippet,
                knownSecrets,
              });
            }
            deleted += 1;
            totalImagesDeleted += 1;
          }

          for (const asset of localAssets) {
            if (remoteHashes.has(asset.info.sha256)) {
              unchanged += 1;
              continue;
            }
            const uploadUrl = `${apiBaseUrl}/upload/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/listings/${encodeURIComponent(localeMeta.locale)}/${encodeURIComponent(imageType)}?uploadType=media`;
            const bytes = readFileSync(asset.filePath);
            const uploadTimeoutMs = Math.max(
              clientOptions.timeoutMs ?? PLAY_UPLOAD_MIN_TIMEOUT_MS,
              PLAY_UPLOAD_MIN_TIMEOUT_MS,
            );
            let upRes: Response;
            try {
              upRes = await fetchWithRetry(uploadUrl, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${token.accessToken}`,
                  "Content-Type": asset.info.contentType,
                  Accept: "application/json",
                },
                body: new Uint8Array(bytes),
                timeoutMs: uploadTimeoutMs,
                ...(clientOptions.fetchImpl !== undefined
                  ? { fetchImpl: clientOptions.fetchImpl }
                  : {}),
                sleep,
              });
            } catch (error) {
              throw wrapPlayTransportError(error, "metadata", knownSecrets);
            }
            const upRead = await safeReadJsonOrText(upRes, knownSecrets);
            if (!upRes.ok) {
              throw mapPlayHttpError({
                status: upRes.status,
                stage: "metadata",
                parsedBody: upRead.parsed,
                textSnippet: upRead.textSnippet,
                knownSecrets,
              });
            }
            const parsedUp = PlayImagesUploadResponseSchema.safeParse(upRead.parsed);
            if (!parsedUp.success) {
              throw new PlayAdapterError({
                code: "PLAY_API_ERROR",
                stage: "metadata",
                actionRequired: "agent",
                statusCode: upRes.status,
                message: "Google Play edits.images.upload returned an unexpected response payload.",
                nextStep: "Inspect Google Play API response format and retry.",
                knownSecrets,
              });
            }
            uploaded += 1;
            totalImagesUploaded += 1;
          }

          imageDiffs[imageType] = { uploaded, deleted, unchanged };
        }

        diffs.push({
          locale: localeMeta.locale,
          listingAction,
          changedFields,
          images: imageDiffs,
        });
      }

      if (shouldCommit) {
        const commitUrl = `${apiBaseUrl}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}:commit`;
        let commitRes: Response;
        try {
          commitRes = await fetchWithRetry(commitUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              Accept: "application/json",
            },
            ...(clientOptions.timeoutMs !== undefined
              ? { timeoutMs: clientOptions.timeoutMs }
              : {}),
            ...(clientOptions.fetchImpl !== undefined
              ? { fetchImpl: clientOptions.fetchImpl }
              : {}),
            sleep,
          });
        } catch (error) {
          throw wrapPlayTransportError(error, "metadata", knownSecrets);
        }
        const commitRead = await safeReadJsonOrText(commitRes, knownSecrets);
        if (!commitRes.ok) {
          throw mapPlayHttpError({
            status: commitRes.status,
            stage: "metadata",
            parsedBody: commitRead.parsed,
            textSnippet: commitRead.textSnippet,
            knownSecrets,
          });
        }
        committed = true;
      }

      return {
        ok: true,
        dryRun: false,
        stage: "metadata",
        status: "METADATA_SYNCED",
        packageName: credentials.packageName,
        editId,
        committed,
        localesUpdated,
        imagesUploaded: totalImagesUploaded,
        imagesDeleted: totalImagesDeleted,
        diffs,
      };
    } finally {
      if (ownsEdit && !committed) {
        await deleteEditBestEffort(token.accessToken, editId);
      }
    }
  }

  return {
    getAccessToken,
    validateAuthReadiness,
    uploadPackage,
    publishTrack,
    syncMetadata,
    fetchStatus,
  };
}
