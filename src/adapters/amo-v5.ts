import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import {
  type ResolvedFirefoxCredentials,
  resolveFirefoxCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import type { FirefoxChannel, FirefoxStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";
import { scrubKnownSecrets } from "./cws-v2.js";

export const AMO_API_BASE_URL = "https://addons.mozilla.org";
export const AMO_JWT_MAX_TTL_SECONDS = 300;
export const AMO_DEFAULT_LOCALE = "en-US";
export const DEFAULT_AMO_UPLOAD_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_AMO_UPLOAD_MAX_POLL_ATTEMPTS = 20;

export type AmoLifecycleStage = "config" | "upload" | "publish" | "status";

export type AmoErrorCode =
  | "MISSING_CREDENTIALS"
  | "MISSING_ADDON_ID"
  | "INVALID_CREDENTIALS"
  | "AUTH_FAILED"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "SOURCE_ARCHIVE_MISSING"
  | "INVALID_SOURCE_ARCHIVE"
  | "UPLOAD_FAILED"
  | "UPLOAD_TIMEOUT"
  | "ADDON_NOT_FOUND"
  | "VERSION_CONFLICT"
  | "PUBLISH_REJECTED"
  | "RATE_LIMITED"
  | "AMO_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

export const AmoChannelSchema = z.enum(["listed", "unlisted"]);

export const AmoUploadValidationMessageSchema = z
  .object({
    id: z.array(z.string()).optional(),
    type: z.string().optional(),
    message: z.string().optional(),
    description: z.union([z.string(), z.array(z.string())]).optional(),
    file: z.string().nullable().optional(),
    line: z.number().nullable().optional(),
    column: z.number().nullable().optional(),
  })
  .passthrough();

export const AmoUploadValidationSchema = z
  .object({
    errors: z.number().optional(),
    warnings: z.number().optional(),
    notices: z.number().optional(),
    success: z.boolean().optional(),
    messages: z.array(AmoUploadValidationMessageSchema).optional(),
  })
  .passthrough();

const AmoUploadResponseSchema = z
  .object({
    uuid: z.string().min(1),
    channel: z.string().optional(),
    processed: z.boolean().optional(),
    submitted: z.boolean().optional(),
    valid: z.boolean().optional(),
    validation: AmoUploadValidationSchema.nullable().optional(),
    version: z.string().nullable().optional(),
    url: z.string().optional(),
  })
  .passthrough();

const AmoVersionFileSchema = z
  .object({
    id: z.number().optional(),
    status: z.string().optional(),
    url: z.string().optional(),
    is_mozilla_signed_extension: z.boolean().optional(),
  })
  .passthrough();

const AmoVersionResponseSchema = z
  .object({
    id: z.number().optional(),
    version: z.string().optional(),
    channel: z.string().optional(),
    reviewed: z.string().nullable().optional(),
    release_notes: z.record(z.string(), z.string()).nullable().optional(),
    approval_notes: z.string().nullable().optional(),
    file: AmoVersionFileSchema.nullable().optional(),
    files: z.array(AmoVersionFileSchema).optional(),
    edit_url: z.string().optional(),
    url: z.string().optional(),
  })
  .passthrough();

const AmoAddonDetailResponseSchema = z
  .object({
    id: z.number().optional(),
    guid: z.string().optional(),
    slug: z.string().optional(),
    status: z.string().optional(),
    default_locale: z.string().optional(),
    is_disabled: z.boolean().optional(),
    is_listed: z.boolean().optional(),
    current_version: AmoVersionResponseSchema.nullable().optional(),
    latest_unlisted_version: AmoVersionResponseSchema.nullable().optional(),
    url: z.string().optional(),
  })
  .passthrough();

export type AmoAuthCredentials = Extract<ResolvedFirefoxCredentials, { readonly ok: true }>;

export interface AmoJwtResult {
  readonly token: string;
  readonly issuer: string;
  readonly jti: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
}

export interface AmoValidationFinding {
  readonly type: string;
  readonly id: readonly string[];
  readonly message: string;
  readonly file: string | null;
  readonly line: number | null;
}

export interface AmoUploadRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
  };
  readonly contentType: "multipart/form-data";
  readonly channel: FirefoxChannel;
  readonly artifactPath: string | null;
  readonly fileName: string;
  readonly byteLength: number;
}

export interface AmoUploadResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "upload";
  readonly status: "UPLOADED" | "UPLOAD_IN_PROGRESS" | "DRY_RUN_OK";
  readonly channel: FirefoxChannel;
  readonly uuid: string | null;
  readonly processed: boolean;
  readonly valid: boolean;
  readonly version: string | null;
  readonly validationErrorCount: number;
  readonly validationWarningCount: number;
  readonly findings: readonly AmoValidationFinding[];
  readonly polledAttempts: number;
  readonly requestPreview?: AmoUploadRequestPreview;
}

export type AmoReleaseNotesInput = string | Readonly<Record<string, string>>;

export interface AmoCreateVersionOptions {
  readonly uploadUuid: string;
  readonly addonId?: string;
  readonly channel?: FirefoxChannel;
  readonly requiresSourceArchive?: boolean;
  readonly sourceArchivePath?: string;
  readonly sourceBytes?: Uint8Array;
  readonly sourceFileName?: string;
  readonly releaseNotes?: AmoReleaseNotesInput;
  readonly defaultLocale?: string;
  readonly approvalNotes?: string;
  readonly license?: string;
  readonly dryRun?: boolean;
}

export interface AmoCreateAddonOptions {
  readonly uploadUuid: string;
  readonly channel?: FirefoxChannel;
  readonly requiresSourceArchive?: boolean;
  readonly sourceArchivePath?: string;
  readonly sourceBytes?: Uint8Array;
  readonly sourceFileName?: string;
  readonly releaseNotes?: AmoReleaseNotesInput;
  readonly defaultLocale?: string;
  readonly approvalNotes?: string;
  readonly license?: string;
  readonly name?: Readonly<Record<string, string>>;
  readonly summary?: Readonly<Record<string, string>>;
  readonly categories?: readonly string[];
  readonly dryRun?: boolean;
}

export interface AmoVersionRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
  };
  readonly contentType: "multipart/form-data" | "application/json";
  readonly uploadUuid: string;
  readonly hasSourceArchive: boolean;
  readonly sourceArchivePath: string | null;
  readonly sourceFileName: string | null;
  readonly sourceByteLength: number | null;
  readonly releaseNotes: Readonly<Record<string, string>> | null;
  readonly hasApprovalNotes: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AmoVersionResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "publish";
  readonly status: string;
  readonly addonId: string | null;
  readonly channel: FirefoxChannel;
  readonly uploadUuid: string;
  readonly versionId: number | null;
  readonly version: string | null;
  readonly fileStatus: string | null;
  readonly hasSourceArchive: boolean;
  readonly releaseNotes: Readonly<Record<string, string>> | null;
  readonly approvalNotesIncluded: boolean;
  readonly editUrl: string | null;
  readonly requestPreview?: AmoVersionRequestPreview;
}

export interface AmoFetchStatusResult {
  readonly ok: true;
  readonly stage: "status";
  readonly status: string;
  readonly addonId: string;
  readonly slug: string | null;
  readonly guid: string | null;
  readonly addonStatus: string | null;
  readonly isDisabled: boolean;
  readonly isListed: boolean | null;
  readonly currentVersion: string | null;
  readonly currentFileStatus: string | null;
  readonly latestUnlistedVersion: string | null;
  readonly latestUnlistedFileStatus: string | null;
  readonly checkedAt: string;
}

export interface AmoClientOptions {
  readonly credentials: AmoAuthCredentials;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly defaultLocale?: string;
}

export interface AmoUploadOptions {
  readonly artifactPath?: string;
  readonly packageBytes?: Uint8Array;
  readonly fileName?: string;
  readonly channel?: FirefoxChannel;
  readonly dryRun?: boolean;
  readonly waitForUpload?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface AmoFetchStatusOptions {
  readonly addonId?: string;
}

const REDACTED = "[REDACTED]";
const JWT_AUTH_HEADER_PATTERN = /\b(JWT)\s+[A-Za-z0-9\-._~+/]+=*/gi;

function collectAmoSecretValues(
  credentials: AmoAuthCredentials,
  extraSecrets: readonly string[] = [],
): string[] {
  const secrets = new Set<string>();
  if (credentials.apiKey.trim().length > 0) {
    secrets.add(credentials.apiKey);
  }
  if (credentials.apiSecret.trim().length > 0) {
    secrets.add(credentials.apiSecret);
  }
  for (const secret of extraSecrets) {
    if (secret.trim().length > 0) {
      secrets.add(secret);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function scrubAmoSecrets(input: string, secrets: readonly string[] = []): string {
  const withAuthScrubbed = input.replace(JWT_AUTH_HEADER_PATTERN, `$1 ${REDACTED}`);
  return scrubKnownSecrets(withAuthScrubbed, secrets);
}

function scrubAmoDetails(
  details: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  const scrubbed = scrubSecrets(details);
  if (typeof scrubbed !== "object" || scrubbed === null || Array.isArray(scrubbed)) {
    return {};
  }
  const serialized = scrubAmoSecrets(JSON.stringify(scrubbed), secrets);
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

export class AmoAdapterError extends Error {
  readonly code: AmoErrorCode;
  readonly stage: AmoLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly statusCode: number | null;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;

  constructor(params: {
    readonly code: AmoErrorCode;
    readonly stage: AmoLifecycleStage;
    readonly actionRequired: ActionRequired;
    readonly message: string;
    readonly nextStep: string;
    readonly statusCode?: number | null;
    readonly details?: Record<string, unknown>;
    readonly knownSecrets?: readonly string[];
    readonly cause?: unknown;
  }) {
    const knownSecrets = params.knownSecrets ?? [];
    super(scrubAmoSecrets(params.message, knownSecrets));
    this.name = "AmoAdapterError";
    this.code = params.code;
    this.stage = params.stage;
    this.actionRequired = params.actionRequired;
    this.statusCode = params.statusCode ?? null;
    this.nextStep = scrubAmoSecrets(params.nextStep, knownSecrets);
    this.details = scrubAmoDetails(params.details ?? {}, knownSecrets);
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }
}

export function assertFirefoxCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: FirefoxStoreConfig,
  stage: AmoLifecycleStage = "config",
): AmoAuthCredentials {
  const resolved = resolveFirefoxCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new AmoAdapterError({
      code: resolved.errorCode,
      stage,
      actionRequired: resolved.actionRequired,
      message: `Missing Firefox AMO credentials: ${resolved.missingKeys.join(", ")}.`,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    });
  }
  return resolved;
}

export function assertAmoAddonId(addonId: string | undefined, stage: AmoLifecycleStage): string {
  if (addonId === undefined || addonId.trim().length === 0) {
    throw new AmoAdapterError({
      code: "MISSING_ADDON_ID",
      stage,
      actionRequired: "agent",
      message: "Firefox AMO addonId is required for version submission and status queries.",
      nextStep:
        "Set browser_specific_settings.gecko.id in manifest.json, stores.firefox.addonId in agent-fastlane.config.json, or AMO_ADDON_ID in .env.",
    });
  }
  return addonId.trim();
}

export function createAmoJwt(
  credentials: Pick<AmoAuthCredentials, "apiKey" | "apiSecret">,
  options: {
    readonly nowMs?: number;
    readonly expiresInSeconds?: number;
    readonly jti?: string;
  } = {},
): AmoJwtResult {
  const apiKey = credentials.apiKey.trim();
  const apiSecret = credentials.apiSecret.trim();

  if (apiKey.length === 0 || apiSecret.length === 0) {
    throw new AmoAdapterError({
      code: "MISSING_CREDENTIALS",
      stage: "config",
      actionRequired: "human",
      message: "AMO_API_KEY and AMO_API_SECRET must be non-empty to sign AMO v5 HS256 JWTs.",
      nextStep:
        "Generate AMO JWT credentials at https://addons.mozilla.org/developers/addon/api/key/ and set AMO_API_KEY and AMO_API_SECRET.",
      knownSecrets: [credentials.apiKey, credentials.apiSecret],
    });
  }

  const ttlSeconds = options.expiresInSeconds ?? AMO_JWT_MAX_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > AMO_JWT_MAX_TTL_SECONDS) {
    throw new AmoAdapterError({
      code: "INVALID_CREDENTIALS",
      stage: "config",
      actionRequired: "agent",
      message: `Invalid AMO JWT lifetime (${String(ttlSeconds)}s). AMO API v5 requires an integer between 1 and ${AMO_JWT_MAX_TTL_SECONDS} seconds.`,
      nextStep: "Configure an AMO JWT expiration between 1 and 300 seconds.",
      knownSecrets: [apiKey, apiSecret],
    });
  }

  const nowMs = options.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1_000);
  const exp = iat + ttlSeconds;
  const jti = options.jti?.trim() || randomBytes(16).toString("hex");

  const header = {
    alg: "HS256",
    typ: "JWT",
  };
  const payload = {
    iss: apiKey,
    jti,
    iat,
    exp,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = createHmac("sha256", apiSecret).update(signingInput).digest("base64url");
  const token = `${signingInput}.${signature}`;

  return {
    token,
    issuer: apiKey,
    jti,
    issuedAt: new Date(iat * 1_000).toISOString(),
    expiresAt: new Date(exp * 1_000).toISOString(),
    expiresInSeconds: ttlSeconds,
  };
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

function isPkZipSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 22) {
    return false;
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  return (
    b0 === 0x50 && b1 === 0x4b && ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06))
  );
}

function loadValidatedZip(params: {
  readonly path?: string | undefined;
  readonly bytes?: Uint8Array | undefined;
  readonly stage: AmoLifecycleStage;
  readonly kind: "artifact" | "source";
  readonly defaultFileName: string;
}): {
  readonly bytes: Uint8Array;
  readonly filePath: string | null;
  readonly fileName: string;
} {
  const isSource = params.kind === "source";
  const missingCode: AmoErrorCode = isSource ? "SOURCE_ARCHIVE_MISSING" : "ARTIFACT_NOT_FOUND";
  const invalidCode: AmoErrorCode = isSource ? "INVALID_SOURCE_ARCHIVE" : "INVALID_ARTIFACT";
  const label = isSource ? "Firefox source-code.zip archive" : "Firefox extension package";

  if (params.bytes !== undefined) {
    if (!isPkZipSignature(params.bytes)) {
      throw new AmoAdapterError({
        code: invalidCode,
        stage: params.stage,
        actionRequired: "agent",
        message: `${label} (${params.path ?? params.defaultFileName}) is empty or lacks a valid ZIP signature.`,
        nextStep: isSource
          ? "Generate a clean source-code.zip archive (e.g. `git archive --format=zip -o source-code.zip HEAD`) before deploying."
          : "Run the Firefox extension build step and verify the output .zip archive is valid.",
        details: { byteLength: params.bytes.byteLength },
      });
    }
    return {
      bytes: params.bytes,
      filePath: params.path ?? null,
      fileName: params.path ? basename(params.path) : params.defaultFileName,
    };
  }

  if (params.path === undefined || params.path.trim().length === 0) {
    throw new AmoAdapterError({
      code: missingCode,
      stage: params.stage,
      actionRequired: "agent",
      message: isSource
        ? "Firefox sourceArchivePath is required when requiresSourceArchive is enabled."
        : "Firefox extension artifactPath is required for AMO upload.",
      nextStep: isSource
        ? "Create a clean source-code.zip (`git archive --format=zip -o source-code.zip HEAD`) and set stores.firefox.sourceArchivePath."
        : "Configure stores.firefox.artifactPath or pass artifactPath/packageBytes.",
    });
  }

  const trimmedPath = params.path.trim();
  if (!existsSync(trimmedPath)) {
    throw new AmoAdapterError({
      code: missingCode,
      stage: params.stage,
      actionRequired: "agent",
      message: `${label} not found at "${trimmedPath}".`,
      nextStep: isSource
        ? "Generate source-code.zip with `git archive --format=zip -o source-code.zip HEAD` before submitting to AMO."
        : "Run the Firefox extension build/zip command before deploying.",
      details: { path: trimmedPath },
    });
  }

  const buffer = readFileSync(trimmedPath);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (!isPkZipSignature(bytes)) {
    throw new AmoAdapterError({
      code: invalidCode,
      stage: params.stage,
      actionRequired: "agent",
      message: `${label} at "${trimmedPath}" does not have a valid ZIP signature.`,
      nextStep: isSource
        ? "Ensure stores.firefox.sourceArchivePath points to a valid ZIP created from clean source files."
        : "Ensure stores.firefox.artifactPath points to a valid packaged .zip/.xpi archive.",
      details: { path: trimmedPath, byteLength: bytes.byteLength },
    });
  }

  return {
    bytes,
    filePath: trimmedPath,
    fileName: basename(trimmedPath),
  };
}

export function normalizeAmoReleaseNotes(
  input: AmoReleaseNotesInput | undefined,
  defaultLocale: string = AMO_DEFAULT_LOCALE,
): Readonly<Record<string, string>> | null {
  if (input === undefined) {
    return null;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return null;
    }
    return { [defaultLocale]: trimmed };
  }

  const normalized: Record<string, string> = {};
  for (const [locale, text] of Object.entries(input)) {
    const trimmedLocale = locale.trim();
    const trimmedText = text.trim();
    if (trimmedLocale.length > 0 && trimmedText.length > 0) {
      normalized[trimmedLocale] = trimmedText;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function normalizeValidationFindings(
  validation: z.infer<typeof AmoUploadValidationSchema> | null | undefined,
  knownSecrets: readonly string[],
): {
  readonly errorCount: number;
  readonly warningCount: number;
  readonly findings: readonly AmoValidationFinding[];
} {
  if (!validation) {
    return { errorCount: 0, warningCount: 0, findings: [] };
  }

  const messages = validation.messages ?? [];
  const findings: AmoValidationFinding[] = messages.map((msg) => {
    const descriptionText = Array.isArray(msg.description)
      ? msg.description.join(" ")
      : (msg.description ?? "");
    const rawMessage = msg.message || descriptionText || "AMO validation issue reported.";
    return {
      type: msg.type ?? "notice",
      id: msg.id ?? [],
      message: scrubAmoSecrets(rawMessage, knownSecrets),
      file: msg.file ?? null,
      line: msg.line ?? null,
    };
  });

  const errorCount = validation.errors ?? findings.filter((item) => item.type === "error").length;
  const warningCount =
    validation.warnings ?? findings.filter((item) => item.type === "warning").length;

  return { errorCount, warningCount, findings };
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
  const scrubbedText = scrubAmoSecrets(rawText, knownSecrets);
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

function extractAmoErrorMessage(
  parsed: unknown | null,
  textSnippet: string,
  knownSecrets: readonly string[],
): string {
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.detail === "string" && record.detail.trim().length > 0) {
      return scrubAmoSecrets(record.detail, knownSecrets);
    }
    if (typeof record.error === "string" && record.error.trim().length > 0) {
      return scrubAmoSecrets(record.error, knownSecrets);
    }
    if (Array.isArray(record.non_field_errors) && record.non_field_errors.length > 0) {
      return scrubAmoSecrets(
        record.non_field_errors.map((entry) => String(entry)).join("; "),
        knownSecrets,
      );
    }
    const fieldMessages: string[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string" && value.trim().length > 0) {
        fieldMessages.push(`${key}: ${value}`);
      } else if (Array.isArray(value) && value.length > 0) {
        fieldMessages.push(`${key}: ${value.map((entry) => String(entry)).join(", ")}`);
      }
    }
    if (fieldMessages.length > 0) {
      return scrubAmoSecrets(fieldMessages.join(" | "), knownSecrets).slice(0, 500);
    }
  }
  return textSnippet || "Mozilla Add-ons (AMO) API request failed.";
}

function mapAmoHttpError(params: {
  readonly status: number;
  readonly stage: AmoLifecycleStage;
  readonly parsedBody: unknown | null;
  readonly textSnippet: string;
  readonly knownSecrets: readonly string[];
}): AmoAdapterError {
  const { status, stage, parsedBody, textSnippet, knownSecrets } = params;
  const message = extractAmoErrorMessage(parsedBody, textSnippet, knownSecrets);
  const lower = message.toLowerCase();

  if (status === 401) {
    return new AmoAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `AMO API v5 authentication failed (HTTP 401): ${message}`,
      nextStep:
        "Verify AMO_API_KEY and AMO_API_SECRET and ensure system clock is synchronized for HS256 JWT exp/iat.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (status === 403) {
    return new AmoAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `AMO API v5 access forbidden (HTTP 403): ${message}`,
      nextStep:
        "Confirm the AMO API key owner is listed as an author/owner of this add-on on addons.mozilla.org.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (status === 404) {
    return new AmoAdapterError({
      code: "ADDON_NOT_FOUND",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `AMO resource or add-on not found (HTTP 404): ${message}`,
      nextStep:
        "Verify AMO_ADDON_ID / stores.firefox.addonId or create the initial add-on listing before submitting a version.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (status === 409) {
    return new AmoAdapterError({
      code: "VERSION_CONFLICT",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `AMO version conflict (HTTP 409): ${message}`,
      nextStep:
        "Bump the extension version in manifest.json / package.json, rebuild, and re-upload.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (status === 429) {
    return new AmoAdapterError({
      code: "RATE_LIMITED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `AMO API v5 rate limit exceeded (HTTP 429): ${message}`,
      nextStep: "Wait for the Retry-After window and retry the AMO API request.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (stage === "upload" && status >= 400 && status < 500) {
    return new AmoAdapterError({
      code: "UPLOAD_FAILED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `AMO package upload rejected (HTTP ${status}): ${message}`,
      nextStep: "Inspect manifest.json, channel (listed/unlisted), and packaged .zip archive.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  if (stage === "publish" && status >= 400 && status < 500) {
    const versionConflict =
      lower.includes("version") &&
      (lower.includes("already exists") || lower.includes("duplicate"));
    const humanRequired =
      lower.includes("owner") ||
      lower.includes("agreement") ||
      lower.includes("disabled") ||
      lower.includes("blocked");
    return new AmoAdapterError({
      code: versionConflict ? "VERSION_CONFLICT" : "PUBLISH_REJECTED",
      stage,
      actionRequired: humanRequired ? "human" : "agent",
      statusCode: status,
      message: `AMO version submission rejected (HTTP ${status}): ${message}`,
      nextStep: versionConflict
        ? "Increment the add-on version in manifest.json, rebuild, and re-submit."
        : humanRequired
          ? "Resolve add-on listing status or developer agreement requirements in the AMO Developer Hub."
          : "Verify upload UUID, source-code.zip attachment, and version metadata fields before retrying.",
      details: { statusCode: status },
      knownSecrets,
    });
  }

  return new AmoAdapterError({
    code: "AMO_API_ERROR",
    stage,
    actionRequired: "agent",
    statusCode: status,
    message: `AMO API v5 error (HTTP ${status}): ${message}`,
    nextStep: "Retry the AMO API v5 request or check addons.mozilla.org service status.",
    details: { statusCode: status },
    knownSecrets,
  });
}

function wrapTransportError(
  error: unknown,
  stage: AmoLifecycleStage,
  knownSecrets: readonly string[],
): AmoAdapterError {
  if (error instanceof AmoAdapterError) {
    return error;
  }
  if (error instanceof HttpTimeoutError) {
    return new AmoAdapterError({
      code: "TIMEOUT_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Retry the AMO API v5 request and verify outbound HTTPS connectivity.",
      details: { url: error.url, timeoutMs: error.timeoutMs },
      knownSecrets,
      cause: error,
    });
  }
  if (error instanceof HttpNetworkError) {
    return new AmoAdapterError({
      code: "NETWORK_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Check outbound HTTPS connectivity to addons.mozilla.org.",
      details: { url: error.url },
      knownSecrets,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : "Unexpected AMO adapter failure.";
  return new AmoAdapterError({
    code: "AMO_API_ERROR",
    stage,
    actionRequired: "agent",
    message,
    nextStep: "Inspect AMO adapter error details and retry.",
    knownSecrets,
    cause: error,
  });
}

function extractVersionFileStatus(
  version: z.infer<typeof AmoVersionResponseSchema> | null | undefined,
): string | null {
  if (!version) {
    return null;
  }
  if (version.file?.status) {
    return version.file.status;
  }
  const firstFile = version.files?.[0];
  return firstFile?.status ?? null;
}

export function normalizeAmoStatus(params: {
  readonly addonId: string;
  readonly raw: z.infer<typeof AmoAddonDetailResponseSchema>;
  readonly checkedAt: string;
}): AmoFetchStatusResult {
  const { addonId, raw, checkedAt } = params;
  const addonStatus = raw.status ?? null;
  const isDisabled = Boolean(raw.is_disabled);
  const currentFileStatus = extractVersionFileStatus(raw.current_version);
  const latestUnlistedFileStatus = extractVersionFileStatus(raw.latest_unlisted_version);

  let normalizedStatus = "UNKNOWN";
  if (isDisabled || addonStatus === "disabled" || addonStatus === "deleted") {
    normalizedStatus = "DISABLED";
  } else if (addonStatus === "nominated" || currentFileStatus === "awaiting_review") {
    normalizedStatus = "PENDING_REVIEW";
  } else if (latestUnlistedFileStatus === "awaiting_review") {
    normalizedStatus = "PENDING_REVIEW";
  } else if (addonStatus === "public" || currentFileStatus === "public") {
    normalizedStatus = "PUBLISHED";
  } else if (latestUnlistedFileStatus === "public") {
    normalizedStatus = "UNLISTED_APPROVED";
  } else if (addonStatus === "incomplete") {
    normalizedStatus = "INCOMPLETE";
  } else if (addonStatus !== null) {
    normalizedStatus = addonStatus.toUpperCase();
  }

  return {
    ok: true,
    stage: "status",
    status: normalizedStatus,
    addonId,
    slug: raw.slug ?? null,
    guid: raw.guid ?? null,
    addonStatus,
    isDisabled,
    isListed: raw.is_listed ?? null,
    currentVersion: raw.current_version?.version ?? null,
    currentFileStatus,
    latestUnlistedVersion: raw.latest_unlisted_version?.version ?? null,
    latestUnlistedFileStatus,
    checkedAt,
  };
}

export interface AmoV5Client {
  validateAuthReadiness(): void;
  generateAuthToken(options?: {
    readonly expiresInSeconds?: number;
    readonly jti?: string;
  }): AmoJwtResult;
  uploadPackage(options: AmoUploadOptions): Promise<AmoUploadResult>;
  createVersion(options: AmoCreateVersionOptions): Promise<AmoVersionResult>;
  createAddon(options: AmoCreateAddonOptions): Promise<AmoVersionResult>;
  fetchStatus(options?: AmoFetchStatusOptions): Promise<AmoFetchStatusResult>;
}

export function createAmoV5Client(clientOptions: AmoClientOptions): AmoV5Client {
  const { credentials } = clientOptions;
  const apiBaseUrl = normalizeBaseUrl(clientOptions.apiBaseUrl ?? AMO_API_BASE_URL);
  const nowMs = clientOptions.nowMs ?? Date.now;
  const sleep = clientOptions.sleep ?? defaultSleep;
  const defaultLocale = clientOptions.defaultLocale ?? AMO_DEFAULT_LOCALE;

  function generateAuthToken(
    options: { readonly expiresInSeconds?: number; readonly jti?: string } = {},
  ): AmoJwtResult {
    return createAmoJwt(credentials, {
      nowMs: nowMs(),
      ...(options.expiresInSeconds !== undefined
        ? { expiresInSeconds: options.expiresInSeconds }
        : {}),
      ...(options.jti !== undefined ? { jti: options.jti } : {}),
    });
  }

  function validateAuthReadiness(): void {
    // Verify API key/secret presence and HS256 JWT signing offline without network calls.
    generateAuthToken();
  }

  async function fetchUploadDetail(
    uploadUuid: string,
    stage: AmoLifecycleStage,
  ): Promise<z.infer<typeof AmoUploadResponseSchema>> {
    const jwt = generateAuthToken();
    const knownSecrets = collectAmoSecretValues(credentials, [jwt.token]);
    const url = `${apiBaseUrl}/api/v5/addons/upload/${encodeURIComponent(uploadUuid)}/`;

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "GET",
        headers: {
          Authorization: `JWT ${jwt.token}`,
          Accept: "application/json",
        },
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, stage, knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapAmoHttpError({
        status: response.status,
        stage,
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedUpload = AmoUploadResponseSchema.safeParse(parsed);
    if (!parsedUpload.success) {
      throw new AmoAdapterError({
        code: "AMO_API_ERROR",
        stage,
        actionRequired: "agent",
        statusCode: response.status,
        message: "AMO upload status endpoint returned an unexpected response payload.",
        nextStep: "Inspect the AMO upload detail response and retry.",
        knownSecrets,
      });
    }

    return parsedUpload.data;
  }

  async function uploadPackage(options: AmoUploadOptions): Promise<AmoUploadResult> {
    const channel: FirefoxChannel = options.channel ?? "listed";
    const url = `${apiBaseUrl}/api/v5/addons/upload/`;
    const loaded = loadValidatedZip({
      path: options.artifactPath,
      bytes: options.packageBytes,
      stage: "upload",
      kind: "artifact",
      defaultFileName: options.fileName ?? "extension.zip",
    });
    const fileName = options.fileName ?? loaded.fileName;

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "upload",
        status: "DRY_RUN_OK",
        channel,
        uuid: null,
        processed: false,
        valid: false,
        version: null,
        validationErrorCount: 0,
        validationWarningCount: 0,
        findings: [],
        polledAttempts: 0,
        requestPreview: {
          method: "POST",
          url,
          headers: {
            Authorization: `JWT ${REDACTED}`,
          },
          contentType: "multipart/form-data",
          channel,
          artifactPath: loaded.filePath,
          fileName,
          byteLength: loaded.bytes.byteLength,
        },
      };
    }

    const jwt = generateAuthToken();
    const knownSecrets = collectAmoSecretValues(credentials, [jwt.token]);

    const form = new FormData();
    form.set("channel", channel);
    form.set(
      "upload",
      new Blob([Uint8Array.from(loaded.bytes)], { type: "application/zip" }),
      fileName,
    );

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          Authorization: `JWT ${jwt.token}`,
          Accept: "application/json",
        },
        body: form,
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, "upload", knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapAmoHttpError({
        status: response.status,
        stage: "upload",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const initialParsed = AmoUploadResponseSchema.safeParse(parsed);
    if (!initialParsed.success) {
      throw new AmoAdapterError({
        code: "AMO_API_ERROR",
        stage: "upload",
        actionRequired: "agent",
        statusCode: response.status,
        message: "AMO upload endpoint returned an unexpected response payload.",
        nextStep: "Inspect AMO API v5 upload response format and retry.",
        knownSecrets,
      });
    }

    let uploadData = initialParsed.data;
    let polledAttempts = 0;
    const waitForUpload = options.waitForUpload ?? true;

    if (!uploadData.processed && waitForUpload) {
      const maxPollAttempts = Math.max(
        1,
        Math.trunc(options.maxPollAttempts ?? DEFAULT_AMO_UPLOAD_MAX_POLL_ATTEMPTS),
      );
      const pollIntervalMs = Math.max(
        0,
        options.pollIntervalMs ?? DEFAULT_AMO_UPLOAD_POLL_INTERVAL_MS,
      );

      for (let attempt = 1; attempt <= maxPollAttempts; attempt += 1) {
        await sleep(pollIntervalMs);
        polledAttempts = attempt;
        uploadData = await fetchUploadDetail(uploadData.uuid, "upload");
        if (uploadData.processed) {
          break;
        }
      }

      if (!uploadData.processed) {
        throw new AmoAdapterError({
          code: "UPLOAD_TIMEOUT",
          stage: "upload",
          actionRequired: "agent",
          message: `Timed out waiting for AMO validation of upload "${uploadData.uuid}" after ${polledAttempts} poll attempts.`,
          nextStep: "Wait briefly and poll AMO upload status or re-run `agent-fastlane deploy`.",
          details: {
            uuid: uploadData.uuid,
            channel,
            polledAttempts,
          },
          knownSecrets,
        });
      }
    }

    const processed = Boolean(uploadData.processed);
    const valid = Boolean(uploadData.valid);
    const { errorCount, warningCount, findings } = normalizeValidationFindings(
      uploadData.validation,
      knownSecrets,
    );

    if (processed && !valid) {
      throw new AmoAdapterError({
        code: "UPLOAD_FAILED",
        stage: "upload",
        actionRequired: "agent",
        statusCode: response.status,
        message: `AMO package validation failed (${errorCount} error(s), ${warningCount} warning(s)).`,
        nextStep:
          "Fix the reported AMO manifest/package validation findings, rebuild the extension .zip, and re-upload.",
        details: {
          uuid: uploadData.uuid,
          channel,
          version: uploadData.version ?? null,
          validationErrorCount: errorCount,
          validationWarningCount: warningCount,
          findings,
        },
        knownSecrets,
      });
    }

    return {
      ok: true,
      dryRun: false,
      stage: "upload",
      status: processed ? "UPLOADED" : "UPLOAD_IN_PROGRESS",
      channel:
        uploadData.channel === "listed" || uploadData.channel === "unlisted"
          ? uploadData.channel
          : channel,
      uuid: uploadData.uuid,
      processed,
      valid,
      version: uploadData.version ?? null,
      validationErrorCount: errorCount,
      validationWarningCount: warningCount,
      findings,
      polledAttempts,
    };
  }

  async function submitVersionRequest(params: {
    readonly url: string;
    readonly addonId: string | null;
    readonly mode: "version" | "addon";
    readonly uploadUuid: string;
    readonly channel: FirefoxChannel;
    readonly requiresSourceArchive: boolean;
    readonly sourceArchivePath?: string | undefined;
    readonly sourceBytes?: Uint8Array | undefined;
    readonly sourceFileName?: string | undefined;
    readonly releaseNotes?: AmoReleaseNotesInput | undefined;
    readonly defaultLocaleOverride?: string | undefined;
    readonly approvalNotes?: string | undefined;
    readonly license?: string | undefined;
    readonly name?: Readonly<Record<string, string>> | undefined;
    readonly summary?: Readonly<Record<string, string>> | undefined;
    readonly categories?: readonly string[] | undefined;
    readonly dryRun: boolean;
  }): Promise<AmoVersionResult> {
    const uploadUuid = params.uploadUuid.trim();
    if (uploadUuid.length === 0) {
      throw new AmoAdapterError({
        code: "PUBLISH_REJECTED",
        stage: "publish",
        actionRequired: "agent",
        message: "uploadUuid is required to submit a Firefox AMO version.",
        nextStep:
          "Upload the built extension .zip via uploadPackage() first to obtain an upload UUID.",
      });
    }

    const shouldLoadSource =
      params.requiresSourceArchive ||
      params.sourceArchivePath !== undefined ||
      params.sourceBytes !== undefined;

    const loadedSource = shouldLoadSource
      ? loadValidatedZip({
          path: params.sourceArchivePath,
          bytes: params.sourceBytes,
          stage: "publish",
          kind: "source",
          defaultFileName: params.sourceFileName ?? "source-code.zip",
        })
      : null;

    const sourceFileName = loadedSource ? (params.sourceFileName ?? loadedSource.fileName) : null;
    const normalizedReleaseNotes = normalizeAmoReleaseNotes(
      params.releaseNotes,
      params.defaultLocaleOverride ?? defaultLocale,
    );
    const trimmedApprovalNotes = params.approvalNotes?.trim();
    const approvalNotes =
      trimmedApprovalNotes !== undefined && trimmedApprovalNotes.length > 0
        ? trimmedApprovalNotes
        : null;
    const trimmedLicense = params.license?.trim();
    const license =
      trimmedLicense !== undefined && trimmedLicense.length > 0 ? trimmedLicense : null;

    const previewPayload: Record<string, unknown> =
      params.mode === "addon"
        ? {
            version: {
              upload: uploadUuid,
              ...(normalizedReleaseNotes !== null ? { release_notes: normalizedReleaseNotes } : {}),
              ...(approvalNotes !== null ? { approval_notes: approvalNotes } : {}),
              ...(license !== null ? { license } : {}),
            },
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.summary !== undefined ? { summary: params.summary } : {}),
            ...(params.categories !== undefined ? { categories: params.categories } : {}),
          }
        : {
            upload: uploadUuid,
            ...(normalizedReleaseNotes !== null ? { release_notes: normalizedReleaseNotes } : {}),
            ...(approvalNotes !== null ? { approval_notes: approvalNotes } : {}),
            ...(license !== null ? { license } : {}),
          };

    const contentType: "multipart/form-data" | "application/json" =
      loadedSource !== null ? "multipart/form-data" : "application/json";

    if (params.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "publish",
        status: "DRY_RUN_OK",
        addonId: params.addonId,
        channel: params.channel,
        uploadUuid,
        versionId: null,
        version: null,
        fileStatus: null,
        hasSourceArchive: loadedSource !== null,
        releaseNotes: normalizedReleaseNotes,
        approvalNotesIncluded: approvalNotes !== null,
        editUrl: null,
        requestPreview: {
          method: "POST",
          url: params.url,
          headers: {
            Authorization: `JWT ${REDACTED}`,
          },
          contentType,
          uploadUuid,
          hasSourceArchive: loadedSource !== null,
          sourceArchivePath: loadedSource?.filePath ?? null,
          sourceFileName,
          sourceByteLength: loadedSource?.bytes.byteLength ?? null,
          releaseNotes: normalizedReleaseNotes,
          hasApprovalNotes: approvalNotes !== null,
          payload: previewPayload,
        },
      };
    }

    const jwt = generateAuthToken();
    const knownSecrets = collectAmoSecretValues(credentials, [jwt.token]);

    let body: RequestInit["body"];
    const headers: Record<string, string> = {
      Authorization: `JWT ${jwt.token}`,
      Accept: "application/json",
    };

    if (loadedSource !== null) {
      const form = new FormData();
      form.set(
        "source",
        new Blob([Uint8Array.from(loadedSource.bytes)], { type: "application/zip" }),
        sourceFileName ?? "source-code.zip",
      );
      if (params.mode === "addon") {
        form.set("version", JSON.stringify(previewPayload.version));
        if (params.name !== undefined) {
          form.set("name", JSON.stringify(params.name));
        }
        if (params.summary !== undefined) {
          form.set("summary", JSON.stringify(params.summary));
        }
        if (params.categories !== undefined) {
          form.set("categories", JSON.stringify(params.categories));
        }
      } else {
        form.set("upload", uploadUuid);
        if (approvalNotes !== null) {
          form.set("approval_notes", approvalNotes);
        }
        if (license !== null) {
          form.set("license", license);
        }
      }
      body = form;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(previewPayload);
    }

    let response: Response;
    try {
      response = await fetchWithRetry(params.url, {
        method: "POST",
        headers,
        body,
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapTransportError(error, "publish", knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapAmoHttpError({
        status: response.status,
        stage: "publish",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    let versionPayload: z.infer<typeof AmoVersionResponseSchema> | undefined;
    let resolvedAddonId = params.addonId;

    if (params.mode === "addon") {
      const parsedAddon = AmoAddonDetailResponseSchema.safeParse(parsed);
      if (!parsedAddon.success) {
        throw new AmoAdapterError({
          code: "AMO_API_ERROR",
          stage: "publish",
          actionRequired: "agent",
          statusCode: response.status,
          message: "AMO add-on creation endpoint returned an unexpected response payload.",
          nextStep: "Inspect AMO add-on response format or query status.",
          knownSecrets,
        });
      }
      resolvedAddonId =
        parsedAddon.data.guid ??
        parsedAddon.data.slug ??
        (parsedAddon.data.id !== undefined ? String(parsedAddon.data.id) : params.addonId);
      versionPayload =
        (params.channel === "unlisted"
          ? parsedAddon.data.latest_unlisted_version
          : parsedAddon.data.current_version) ??
        parsedAddon.data.current_version ??
        parsedAddon.data.latest_unlisted_version ??
        undefined;
    } else {
      const parsedVersion = AmoVersionResponseSchema.safeParse(parsed);
      if (!parsedVersion.success) {
        throw new AmoAdapterError({
          code: "AMO_API_ERROR",
          stage: "publish",
          actionRequired: "agent",
          statusCode: response.status,
          message: "AMO version creation endpoint returned an unexpected response payload.",
          nextStep: "Check AMO add-on versions in the Developer Hub or run status.",
          knownSecrets,
        });
      }
      versionPayload = parsedVersion.data;

      // AMO v5 rejects stringified `release_notes` inside multipart/form-data;
      // apply localized `release_notes` via a follow-up JSON PATCH on the created version.
      if (
        loadedSource !== null &&
        normalizedReleaseNotes !== null &&
        versionPayload.id !== undefined
      ) {
        const patchUrl = `${params.url.replace(/\/+$/, "")}/${encodeURIComponent(String(versionPayload.id))}/`;
        let patchResponse: Response;
        try {
          patchResponse = await fetchWithRetry(patchUrl, {
            method: "PATCH",
            headers: {
              Authorization: `JWT ${jwt.token}`,
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ release_notes: normalizedReleaseNotes }),
            ...(clientOptions.timeoutMs !== undefined
              ? { timeoutMs: clientOptions.timeoutMs }
              : {}),
            ...(clientOptions.fetchImpl !== undefined
              ? { fetchImpl: clientOptions.fetchImpl }
              : {}),
            sleep,
          });
        } catch (error) {
          throw wrapTransportError(error, "publish", knownSecrets);
        }

        const { parsed: patchParsed, textSnippet: patchSnippet } = await safeReadJsonOrText(
          patchResponse,
          knownSecrets,
        );
        if (!patchResponse.ok) {
          throw mapAmoHttpError({
            status: patchResponse.status,
            stage: "publish",
            parsedBody: patchParsed,
            textSnippet: patchSnippet,
            knownSecrets,
          });
        }
        const parsedPatched = AmoVersionResponseSchema.safeParse(patchParsed);
        if (parsedPatched.success) {
          versionPayload = parsedPatched.data;
        }
      }
    }

    const fileStatus = extractVersionFileStatus(versionPayload);
    const resolvedChannel: FirefoxChannel =
      versionPayload?.channel === "listed" || versionPayload?.channel === "unlisted"
        ? versionPayload.channel
        : params.channel;

    const status =
      fileStatus === "public"
        ? resolvedChannel === "unlisted"
          ? "UNLISTED_APPROVED"
          : "PUBLISHED"
        : "PENDING_REVIEW";

    return {
      ok: true,
      dryRun: false,
      stage: "publish",
      status,
      addonId: resolvedAddonId,
      channel: resolvedChannel,
      uploadUuid,
      versionId: versionPayload?.id ?? null,
      version: versionPayload?.version ?? null,
      fileStatus,
      hasSourceArchive: loadedSource !== null,
      releaseNotes: versionPayload?.release_notes ?? normalizedReleaseNotes,
      approvalNotesIncluded: approvalNotes !== null,
      editUrl: versionPayload?.edit_url ?? versionPayload?.url ?? null,
    };
  }

  async function createVersion(options: AmoCreateVersionOptions): Promise<AmoVersionResult> {
    const addonId = assertAmoAddonId(options.addonId ?? credentials.addonId, "publish");
    const url = `${apiBaseUrl}/api/v5/addons/addon/${encodeURIComponent(addonId)}/versions/`;

    return submitVersionRequest({
      url,
      addonId,
      mode: "version",
      uploadUuid: options.uploadUuid,
      channel: options.channel ?? "listed",
      requiresSourceArchive: options.requiresSourceArchive ?? false,
      sourceArchivePath: options.sourceArchivePath,
      sourceBytes: options.sourceBytes,
      sourceFileName: options.sourceFileName,
      releaseNotes: options.releaseNotes,
      defaultLocaleOverride: options.defaultLocale,
      approvalNotes: options.approvalNotes,
      license: options.license,
      dryRun: Boolean(options.dryRun),
    });
  }

  async function createAddon(options: AmoCreateAddonOptions): Promise<AmoVersionResult> {
    const url = `${apiBaseUrl}/api/v5/addons/addon/`;

    return submitVersionRequest({
      url,
      addonId: credentials.addonId ?? null,
      mode: "addon",
      uploadUuid: options.uploadUuid,
      channel: options.channel ?? "listed",
      requiresSourceArchive: options.requiresSourceArchive ?? false,
      sourceArchivePath: options.sourceArchivePath,
      sourceBytes: options.sourceBytes,
      sourceFileName: options.sourceFileName,
      releaseNotes: options.releaseNotes,
      defaultLocaleOverride: options.defaultLocale,
      approvalNotes: options.approvalNotes,
      license: options.license,
      name: options.name,
      summary: options.summary,
      categories: options.categories,
      dryRun: Boolean(options.dryRun),
    });
  }

  async function fetchStatus(options: AmoFetchStatusOptions = {}): Promise<AmoFetchStatusResult> {
    const addonId = assertAmoAddonId(options.addonId ?? credentials.addonId, "status");
    const jwt = generateAuthToken();
    const knownSecrets = collectAmoSecretValues(credentials, [jwt.token]);
    const url = `${apiBaseUrl}/api/v5/addons/addon/${encodeURIComponent(addonId)}/`;

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "GET",
        headers: {
          Authorization: `JWT ${jwt.token}`,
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
      throw mapAmoHttpError({
        status: response.status,
        stage: "status",
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    const parsedDetail = AmoAddonDetailResponseSchema.safeParse(parsed);
    if (!parsedDetail.success) {
      throw new AmoAdapterError({
        code: "AMO_API_ERROR",
        stage: "status",
        actionRequired: "agent",
        statusCode: response.status,
        message: "AMO add-on detail endpoint returned an unexpected response payload.",
        nextStep: "Inspect AMO API v5 response format and retry status.",
        knownSecrets,
      });
    }

    return normalizeAmoStatus({
      addonId,
      raw: parsedDetail.data,
      checkedAt: new Date(nowMs()).toISOString(),
    });
  }

  return {
    validateAuthReadiness,
    generateAuthToken,
    uploadPackage,
    createVersion,
    createAddon,
    fetchStatus,
  };
}
