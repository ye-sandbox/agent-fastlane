import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import {
  type ResolvedAppleCredentials,
  resolveAppleCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import type { AppleDistribution, ApplePlatform, AppleStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";
import type { AppleLocaleMetadata } from "../preflight/metadata.js";
import { scrubKnownSecrets } from "./cws-v2.js";

export const ASC_API_BASE_URL = "https://api.appstoreconnect.apple.com";
export const ASC_JWT_MAX_TTL_SECONDS = 1_200;
export const ASC_DEFAULT_LOCALE = "en-US";
export const DEFAULT_ASC_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_ASC_MAX_POLL_ATTEMPTS = 15;

export type AscLifecycleStage = "config" | "metadata" | "upload" | "publish" | "status";

export type AscErrorCode =
  | "MISSING_CREDENTIALS"
  | "MISSING_APPLE_APP_ID"
  | "MISSING_FIRST_LISTING"
  | "MISSING_BUILD_METADATA"
  | "INVALID_PRIVATE_KEY"
  | "AUTH_FAILED"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "UPLOAD_FAILED"
  | "UPLOAD_TIMEOUT"
  | "VERSION_CONFLICT"
  | "PUBLISH_REJECTED"
  | "RATE_LIMITED"
  | "ASC_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

const AscApiErrorItemSchema = z
  .object({
    id: z.string().optional(),
    status: z.string().optional(),
    code: z.string().optional(),
    title: z.string().optional(),
    detail: z.string().optional(),
  })
  .passthrough();

const AscApiErrorEnvelopeSchema = z
  .object({
    errors: z.array(AscApiErrorItemSchema).optional(),
  })
  .passthrough();

const AscResourceRefSchema = z.object({
  type: z.string().optional(),
  id: z.string().min(1),
});

const AscRelationshipDataSchema = z
  .object({
    data: AscResourceRefSchema.nullable().optional(),
  })
  .passthrough();

const AscUploadOperationHeaderSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
});

const AscUploadOperationSchema = z
  .object({
    method: z.string().default("PUT"),
    url: z.string().min(1),
    length: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    requestHeaders: z.array(AscUploadOperationHeaderSchema).optional(),
  })
  .passthrough();

const AscBuildUploadResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
        type: z.string().optional(),
        attributes: z
          .object({
            cfBundleShortVersionString: z.string().optional(),
            cfBundleVersion: z.string().optional(),
            platform: z.string().optional(),
            state: z
              .object({
                state: z.string().optional(),
                errors: z.array(z.unknown()).optional(),
                warnings: z.array(z.unknown()).optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        relationships: z
          .object({
            build: AscRelationshipDataSchema.optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const AscBuildUploadFileResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
        type: z.string().optional(),
        attributes: z
          .object({
            fileName: z.string().optional(),
            fileSize: z.number().optional(),
            uploaded: z.boolean().optional(),
            uploadOperations: z.array(AscUploadOperationSchema).optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const AscAppsListResponseSchema = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string().min(1),
          attributes: z
            .object({
              bundleId: z.string().optional(),
              name: z.string().optional(),
            })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const AscBuildsListResponseSchema = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string().min(1),
          attributes: z
            .object({
              version: z.string().optional(),
              processingState: z.string().optional(),
              uploadedDate: z.string().optional(),
            })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const AscVersionResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
        attributes: z
          .object({
            platform: z.string().optional(),
            versionString: z.string().optional(),
            appStoreState: z.string().optional(),
            appVersionState: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const AscVersionsListResponseSchema = z
  .object({
    data: z.array(AscVersionResponseSchema.shape.data),
  })
  .passthrough();

const AscReviewSubmissionResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
        attributes: z
          .object({
            platform: z.string().optional(),
            state: z.string().optional(),
            submittedDate: z.string().nullable().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const AscReviewSubmissionsListResponseSchema = z
  .object({
    data: z.array(AscReviewSubmissionResponseSchema.shape.data),
  })
  .passthrough();

const AscSimpleListResponseSchema = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string().min(1),
          attributes: z.record(z.string(), z.unknown()).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const AscAppScreenshotResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
        type: z.string().optional(),
        attributes: z
          .object({
            fileName: z.string().optional(),
            fileSize: z.number().optional(),
            sourceFileChecksum: z.string().nullable().optional(),
            uploaded: z.boolean().optional(),
            uploadOperations: z.array(AscUploadOperationSchema).optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const AscSingleDataOptionalResponseSchema = z
  .object({
    data: z
      .object({
        id: z.string().min(1),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export type AscAuthCredentials = Extract<ResolvedAppleCredentials, { readonly ok: true }>;

export interface AscJwtResult {
  readonly token: string;
  readonly keyId: string;
  readonly issuerId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
}

export interface AscUploadRequestPreview {
  readonly createUpload: {
    readonly method: "POST";
    readonly url: string;
    readonly headers: {
      readonly Authorization: string;
      readonly "Content-Type": "application/json";
    };
    readonly body: Record<string, unknown>;
  };
  readonly createFile: {
    readonly method: "POST";
    readonly url: string;
    readonly fileName: string;
    readonly fileSize: number;
    readonly uti: string;
  };
  readonly commitFile: {
    readonly method: "PATCH";
    readonly url: string;
  };
  readonly artifactPath: string | null;
}

export interface AscUploadResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "upload";
  readonly status: "UPLOADED" | "UPLOAD_IN_PROGRESS" | "DRY_RUN_OK";
  readonly appId: string;
  readonly bundleId: string | null;
  readonly platform: ApplePlatform;
  readonly versionName: string;
  readonly buildNumber: string;
  readonly buildUploadId: string | null;
  readonly buildUploadFileId: string | null;
  readonly buildId: string | null;
  readonly uploadState: string | null;
  readonly chunksUploaded: number;
  readonly polledAttempts: number;
  readonly requestPreview?: AscUploadRequestPreview;
}

export interface AscPublishRequestPreview {
  readonly distribution: AppleDistribution;
  readonly steps: readonly {
    readonly method: "POST" | "PATCH";
    readonly url: string;
    readonly body: Record<string, unknown>;
  }[];
}

export interface AscPublishResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "publish";
  readonly status: string;
  readonly appId: string;
  readonly platform: ApplePlatform;
  readonly distribution: AppleDistribution;
  readonly versionName: string | null;
  readonly buildId: string | null;
  readonly appStoreVersionId: string | null;
  readonly reviewSubmissionId: string | null;
  readonly releaseNotesIncluded: boolean;
  readonly approvalNotesIncluded: boolean;
  readonly requestPreview?: AscPublishRequestPreview;
}

export interface AscFetchStatusResult {
  readonly ok: true;
  readonly stage: "status";
  readonly status: string;
  readonly appId: string;
  readonly bundleId: string | null;
  readonly platform: ApplePlatform;
  readonly latestBuildId: string | null;
  readonly latestBuildVersion: string | null;
  readonly latestBuildProcessingState: string | null;
  readonly appStoreVersionId: string | null;
  readonly appStoreVersionString: string | null;
  readonly appStoreState: string | null;
  readonly reviewSubmissionId: string | null;
  readonly reviewSubmissionState: string | null;
  readonly checkedAt: string;
}

export interface AscClientOptions {
  readonly credentials: AscAuthCredentials;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly defaultLocale?: string;
}

export interface AscUploadOptions {
  readonly artifactPath?: string;
  readonly packageBytes?: Uint8Array;
  readonly fileName?: string;
  readonly platform?: ApplePlatform;
  readonly versionName?: string;
  readonly buildNumber?: string;
  readonly dryRun?: boolean;
  readonly waitForProcessing?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface AscPublishOptions {
  readonly distribution?: AppleDistribution;
  readonly platform?: ApplePlatform;
  readonly versionName?: string;
  readonly buildNumber?: string;
  readonly buildId?: string;
  readonly releaseNotes?: string;
  readonly approvalNotes?: string;
  readonly locale?: string;
  readonly betaGroupIds?: readonly string[];
  readonly dryRun?: boolean;
}

export interface AscFetchStatusOptions {
  readonly platform?: ApplePlatform;
}

export interface AscMetadataScreenshotDiff {
  readonly uploaded: number;
  readonly deleted: number;
  readonly unchanged: number;
}

export interface AscMetadataLocaleDiff {
  readonly locale: string;
  readonly appInfoAction: "create" | "update" | "unchanged" | "planned";
  readonly versionAction: "create" | "update" | "unchanged" | "planned";
  readonly changedFields: readonly string[];
  readonly screenshots: Readonly<Record<string, AscMetadataScreenshotDiff>>;
}

export interface AscMetadataSyncOptions {
  readonly locales: readonly AppleLocaleMetadata[];
  readonly platform?: ApplePlatform;
  readonly versionString?: string;
  readonly dryRun?: boolean;
}

export interface AscMetadataSyncResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "metadata";
  readonly status: "METADATA_SYNCED" | "DRY_RUN_OK";
  readonly appId: string | null;
  readonly appStoreVersionId: string | null;
  readonly appInfoId: string | null;
  readonly localesUpdated: number;
  readonly screenshotsUploaded: number;
  readonly screenshotsDeleted: number;
  readonly diffs: readonly AscMetadataLocaleDiff[];
}

const REDACTED = "[REDACTED]";

function scrubAscDetails(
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

export class AscAdapterError extends Error {
  readonly code: AscErrorCode;
  readonly stage: AscLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly statusCode: number | null;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;

  constructor(params: {
    readonly code: AscErrorCode;
    readonly stage: AscLifecycleStage;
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
    this.name = "AscAdapterError";
    this.code = params.code;
    this.stage = params.stage;
    this.actionRequired = params.actionRequired;
    this.statusCode = params.statusCode ?? null;
    this.nextStep = scrubKnownSecrets(params.nextStep, knownSecrets);
    this.details = scrubAscDetails(params.details ?? {}, knownSecrets);
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }
}

export function assertAppleCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: AppleStoreConfig,
  stage: AscLifecycleStage = "config",
): AscAuthCredentials {
  const resolved = resolveAppleCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new AscAdapterError({
      code: resolved.errorCode,
      stage,
      actionRequired: resolved.actionRequired,
      message: `Missing Apple App Store Connect credentials: ${resolved.missingKeys.join(", ")}.`,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    });
  }
  return resolved;
}

export function parseAscPrivateKey(rawOrPath: string): string {
  const trimmed = rawOrPath.trim();
  let pemText = trimmed;

  if (!trimmed.includes("BEGIN") || !trimmed.includes("PRIVATE KEY")) {
    if (!existsSync(trimmed)) {
      throw new AscAdapterError({
        code: "INVALID_PRIVATE_KEY",
        stage: "config",
        actionRequired: "human",
        message: "ASC_PRIVATE_KEY file path does not exist and is not an inline PEM key.",
        nextStep:
          "Provide a valid App Store Connect .p8 private key path or inline PEM string in ASC_PRIVATE_KEY.",
      });
    }
    try {
      pemText = readFileSync(trimmed, "utf8");
    } catch (error) {
      throw new AscAdapterError({
        code: "INVALID_PRIVATE_KEY",
        stage: "config",
        actionRequired: "human",
        message: "Failed to read ASC_PRIVATE_KEY .p8 file.",
        nextStep: "Verify read permissions for the App Store Connect .p8 key file.",
        cause: error,
      });
    }
  }

  const normalized = pemText.replace(/\\n/g, "\n").trim();
  if (!normalized.includes("BEGIN") || !normalized.includes("PRIVATE KEY")) {
    throw new AscAdapterError({
      code: "INVALID_PRIVATE_KEY",
      stage: "config",
      actionRequired: "human",
      message: "ASC_PRIVATE_KEY must be a valid PKCS#8 PEM private key (.p8).",
      nextStep: "Download the AuthKey_*.p8 key from App Store Connect and set ASC_PRIVATE_KEY.",
      knownSecrets: [rawOrPath, pemText, normalized],
    });
  }

  return normalized;
}

export function createAscJwt(
  credentials: Pick<AscAuthCredentials, "keyId" | "issuerId" | "privateKey">,
  options: {
    readonly nowMs?: number;
    readonly expiresInSeconds?: number;
  } = {},
): AscJwtResult {
  const keyId = credentials.keyId.trim();
  const issuerId = credentials.issuerId.trim();

  if (keyId.length === 0 || issuerId.length === 0) {
    throw new AscAdapterError({
      code: "MISSING_CREDENTIALS",
      stage: "config",
      actionRequired: "human",
      message: "ASC_KEY_ID and ASC_ISSUER_ID must be non-empty.",
      nextStep: "Set ASC_KEY_ID, ASC_ISSUER_ID, and ASC_PRIVATE_KEY in .env or CI secrets.",
      knownSecrets: [credentials.privateKey],
    });
  }

  const ttlSeconds = options.expiresInSeconds ?? ASC_JWT_MAX_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > ASC_JWT_MAX_TTL_SECONDS) {
    throw new AscAdapterError({
      code: "INVALID_PRIVATE_KEY",
      stage: "config",
      actionRequired: "agent",
      message: `Invalid ASC JWT lifetime (${String(ttlSeconds)}s). App Store Connect requires 1..${ASC_JWT_MAX_TTL_SECONDS}s.`,
      nextStep: "Configure an App Store Connect JWT lifetime between 1 and 1200 seconds.",
      knownSecrets: [credentials.privateKey],
    });
  }

  const pemKey = parseAscPrivateKey(credentials.privateKey);
  const nowMs = options.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1_000);
  const exp = iat + ttlSeconds;

  const header = {
    alg: "ES256",
    kid: keyId,
    typ: "JWT",
  };
  const payload = {
    iss: issuerId,
    iat,
    exp,
    aud: "appstoreconnect-v1",
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  try {
    const signer = createSign("SHA256");
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign({ key: pemKey, dsaEncoding: "ieee-p1363" }).toString("base64url");

    return {
      token: `${signingInput}.${signature}`,
      keyId,
      issuerId,
      issuedAt: new Date(iat * 1_000).toISOString(),
      expiresAt: new Date(exp * 1_000).toISOString(),
      expiresInSeconds: ttlSeconds,
    };
  } catch (error) {
    throw new AscAdapterError({
      code: "INVALID_PRIVATE_KEY",
      stage: "config",
      actionRequired: "human",
      message: "Failed to sign App Store Connect ES256 JWT with ASC_PRIVATE_KEY.",
      nextStep: "Verify ASC_PRIVATE_KEY is a valid ECDSA P-256 .p8 private key.",
      knownSecrets: [credentials.privateKey, pemKey],
      cause: error,
    });
  }
}

export function normalizeAscStatus(params: {
  readonly appStoreState?: string | null;
  readonly reviewSubmissionState?: string | null;
  readonly buildProcessingState?: string | null;
}): string {
  const { appStoreState, reviewSubmissionState, buildProcessingState } = params;

  if (
    appStoreState === "READY_FOR_SALE" ||
    appStoreState === "READY_FOR_DISTRIBUTION" ||
    reviewSubmissionState === "COMPLETE"
  ) {
    return "PUBLISHED";
  }

  if (
    appStoreState === "REJECTED" ||
    appStoreState === "DEVELOPER_REJECTED" ||
    appStoreState === "METADATA_REJECTED" ||
    appStoreState === "INVALID_BINARY" ||
    reviewSubmissionState === "UNRESOLVED_ISSUES"
  ) {
    return "REJECTED";
  }

  if (
    appStoreState === "WAITING_FOR_REVIEW" ||
    appStoreState === "IN_REVIEW" ||
    appStoreState === "PENDING_DEVELOPER_RELEASE" ||
    appStoreState === "WAITING_FOR_EXPORT_COMPLIANCE" ||
    reviewSubmissionState === "WAITING_FOR_REVIEW" ||
    reviewSubmissionState === "IN_REVIEW" ||
    reviewSubmissionState === "SUBMITTED"
  ) {
    return "PENDING_REVIEW";
  }

  if (appStoreState === "PREPARE_FOR_SUBMISSION") {
    return "DRAFT";
  }

  if (buildProcessingState === "PROCESSING") {
    return "UPLOAD_IN_PROGRESS";
  }
  if (buildProcessingState === "VALID") {
    return "UPLOADED";
  }
  if (buildProcessingState === "INVALID" || buildProcessingState === "FAILED") {
    return "FAILED";
  }

  return appStoreState ?? reviewSubmissionState ?? buildProcessingState ?? "UNKNOWN";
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

function loadAppleArtifactBytes(
  options: AscUploadOptions,
  platform: ApplePlatform,
): { readonly bytes: Uint8Array; readonly artifactPath: string | null; readonly fileName: string } {
  const defaultFileName = platform === "MAC_OS" ? "app.pkg" : "app.ipa";

  if (options.packageBytes !== undefined) {
    if (
      options.packageBytes.byteLength === 0 ||
      (platform !== "MAC_OS" && !isPkZipSignature(options.packageBytes))
    ) {
      throw new AscAdapterError({
        code: "INVALID_ARTIFACT",
        stage: "upload",
        actionRequired: "agent",
        message: `Apple artifact "${options.artifactPath ?? defaultFileName}" is empty or lacks a valid IPA/ZIP signature.`,
        nextStep: "Build a valid signed .ipa archive before deploying to App Store Connect.",
        details: { byteLength: options.packageBytes.byteLength, platform },
      });
    }
    return {
      bytes: options.packageBytes,
      artifactPath: options.artifactPath ?? null,
      fileName:
        options.fileName ??
        (options.artifactPath ? basename(options.artifactPath) : defaultFileName),
    };
  }

  if (options.artifactPath === undefined || options.artifactPath.trim().length === 0) {
    throw new AscAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: "Apple artifactPath is required for App Store Connect upload.",
      nextStep: "Configure stores.apple.artifactPath or pass artifactPath/packageBytes.",
    });
  }

  if (!existsSync(options.artifactPath)) {
    throw new AscAdapterError({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
      message: `Apple artifact not found at "${options.artifactPath}".`,
      nextStep:
        "Run the iOS/macOS archive & export step to generate the .ipa/.pkg before deploying.",
      details: { artifactPath: options.artifactPath, platform },
    });
  }

  const buffer = readFileSync(options.artifactPath);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.byteLength === 0 || (platform !== "MAC_OS" && !isPkZipSignature(bytes))) {
    throw new AscAdapterError({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
      message: `Apple artifact "${options.artifactPath}" does not have a valid IPA/ZIP signature.`,
      nextStep: "Ensure stores.apple.artifactPath points to a valid exported .ipa package.",
      details: { artifactPath: options.artifactPath, byteLength: bytes.byteLength },
    });
  }

  return {
    bytes,
    artifactPath: options.artifactPath,
    fileName: options.fileName ?? basename(options.artifactPath),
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

function extractAscErrorInfo(
  parsed: unknown | null,
  textSnippet: string,
  knownSecrets: readonly string[],
): { readonly message: string; readonly apiCode: string | null } {
  if (parsed !== null) {
    const parsedEnvelope = AscApiErrorEnvelopeSchema.safeParse(parsed);
    const first = parsedEnvelope.success ? parsedEnvelope.data.errors?.[0] : undefined;
    if (first !== undefined) {
      const msg = first.detail || first.title || textSnippet;
      return {
        message: scrubKnownSecrets(msg, knownSecrets),
        apiCode: first.code ?? null,
      };
    }
  }
  return {
    message: textSnippet || "App Store Connect API request failed.",
    apiCode: null,
  };
}

function mapAscHttpError(params: {
  readonly status: number;
  readonly stage: AscLifecycleStage;
  readonly parsedBody: unknown | null;
  readonly textSnippet: string;
  readonly knownSecrets: readonly string[];
}): AscAdapterError {
  const { status, stage, parsedBody, textSnippet, knownSecrets } = params;
  const { message, apiCode } = extractAscErrorInfo(parsedBody, textSnippet, knownSecrets);
  const lower = message.toLowerCase();

  if (status === 401) {
    return new AscAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `App Store Connect authentication failed (HTTP 401): ${message}`,
      nextStep: "Verify ASC_KEY_ID, ASC_ISSUER_ID, and ASC_PRIVATE_KEY (.p8) validity.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (status === 403) {
    return new AscAdapterError({
      code: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `App Store Connect access forbidden (HTTP 403): ${message}`,
      nextStep: "Ensure the App Store Connect API Key has App Manager or Admin role access.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (status === 404) {
    return new AscAdapterError({
      code: "MISSING_FIRST_LISTING",
      stage,
      actionRequired: "human",
      statusCode: status,
      message: `App Store Connect resource not found (HTTP 404): ${message}`,
      nextStep:
        "Verify ASC_APP_ID / ASC_BUNDLE_ID and ensure the App record exists in App Store Connect.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (status === 409) {
    const versionConflict =
      lower.includes("version") ||
      lower.includes("duplicate") ||
      lower.includes("already exists") ||
      apiCode?.includes("CONFLICT") === true;
    return new AscAdapterError({
      code: versionConflict ? "VERSION_CONFLICT" : "PUBLISH_REJECTED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `App Store Connect conflict (HTTP 409): ${message}`,
      nextStep: versionConflict
        ? "Increment CFBundleVersion / CFBundleShortVersionString, rebuild .ipa, and retry."
        : "Resolve the active App Store Connect submission or version state conflict and retry.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (status === 429) {
    return new AscAdapterError({
      code: "RATE_LIMITED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `App Store Connect API rate limit exceeded (HTTP 429): ${message}`,
      nextStep: "Wait briefly and retry the App Store Connect API request.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (stage === "upload" && status >= 400 && status < 500) {
    return new AscAdapterError({
      code: "UPLOAD_FAILED",
      stage,
      actionRequired: "agent",
      statusCode: status,
      message: `App Store Connect build upload rejected (HTTP ${status}): ${message}`,
      nextStep: "Verify CFBundleShortVersionString, CFBundleVersion, and .ipa code signing.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  if (stage === "publish" && status >= 400 && status < 500) {
    const humanRequired =
      lower.includes("agreement") ||
      lower.includes("contract") ||
      lower.includes("tax") ||
      lower.includes("privacy");
    return new AscAdapterError({
      code: "PUBLISH_REJECTED",
      stage,
      actionRequired: humanRequired ? "human" : "agent",
      statusCode: status,
      message: `App Store Connect submission rejected (HTTP ${status}): ${message}`,
      nextStep: humanRequired
        ? "Complete required App Store Connect agreements, privacy disclosures, or metadata in the portal."
        : "Resolve missing screenshots, release notes, or version metadata and retry submission.",
      details: { statusCode: status, apiCode },
      knownSecrets,
    });
  }

  return new AscAdapterError({
    code: "ASC_API_ERROR",
    stage,
    actionRequired: "agent",
    statusCode: status,
    message: `App Store Connect API error (HTTP ${status}): ${message}`,
    nextStep: "Retry the request or inspect App Store Connect service status.",
    details: { statusCode: status, apiCode },
    knownSecrets,
  });
}

function wrapAscTransportError(
  error: unknown,
  stage: AscLifecycleStage,
  knownSecrets: readonly string[],
): AscAdapterError {
  if (error instanceof AscAdapterError) {
    return error;
  }
  if (error instanceof HttpTimeoutError) {
    return new AscAdapterError({
      code: "TIMEOUT_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Retry the App Store Connect request; verify network connectivity.",
      details: { url: error.url, timeoutMs: error.timeoutMs },
      knownSecrets,
      cause: error,
    });
  }
  if (error instanceof HttpNetworkError) {
    return new AscAdapterError({
      code: "NETWORK_ERROR",
      stage,
      actionRequired: "agent",
      message: error.message,
      nextStep: "Check outbound HTTPS connectivity to api.appstoreconnect.apple.com.",
      details: { url: error.url },
      knownSecrets,
      cause: error,
    });
  }
  const message =
    error instanceof Error ? error.message : "Unexpected App Store Connect adapter error.";
  return new AscAdapterError({
    code: "ASC_API_ERROR",
    stage,
    actionRequired: "agent",
    message,
    nextStep: "Inspect App Store Connect adapter error details and retry.",
    knownSecrets,
    cause: error,
  });
}

export interface AscV1Client {
  getJwt(forceRefresh?: boolean): AscJwtResult;
  validateAuthReadiness(): void;
  resolveAppId(): Promise<string>;
  uploadBuild(options: AscUploadOptions): Promise<AscUploadResult>;
  submitRelease(options: AscPublishOptions): Promise<AscPublishResult>;
  syncMetadata(options: AscMetadataSyncOptions): Promise<AscMetadataSyncResult>;
  fetchStatus(options?: AscFetchStatusOptions): Promise<AscFetchStatusResult>;
}

export function createAscV1Client(clientOptions: AscClientOptions): AscV1Client {
  const { credentials } = clientOptions;
  const apiBaseUrl = normalizeBaseUrl(clientOptions.apiBaseUrl ?? ASC_API_BASE_URL);
  const nowMs = clientOptions.nowMs ?? Date.now;
  const sleep = clientOptions.sleep ?? defaultSleep;
  const defaultLocale = clientOptions.defaultLocale ?? ASC_DEFAULT_LOCALE;

  let cachedJwt: { readonly jwt: AscJwtResult; readonly expiresAtMs: number } | null = null;
  let cachedAppId: string | null = credentials.appId ?? null;

  function getJwt(forceRefresh = false): AscJwtResult {
    if (!forceRefresh && cachedJwt !== null) {
      if (cachedJwt.expiresAtMs - nowMs() > 60_000) {
        return cachedJwt.jwt;
      }
    }
    const jwt = createAscJwt(credentials, { nowMs: nowMs() });
    cachedJwt = {
      jwt,
      expiresAtMs: nowMs() + jwt.expiresInSeconds * 1_000,
    };
    return jwt;
  }

  function validateAuthReadiness(): void {
    if (credentials.appId === undefined && credentials.bundleId === undefined) {
      throw new AscAdapterError({
        code: "MISSING_APPLE_APP_ID",
        stage: "config",
        actionRequired: "agent",
        message: "Apple App Store Connect appId or bundleId is required.",
        nextStep:
          "Set ASC_APP_ID / ASC_BUNDLE_ID in .env or stores.apple.appId / stores.apple.bundleId in agent-fastlane.config.json.",
        knownSecrets: [credentials.privateKey],
      });
    }
    getJwt(true);
  }

  async function ascRequest(params: {
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly path: string;
    readonly stage: AscLifecycleStage;
    readonly body?: unknown;
  }): Promise<{
    readonly status: number;
    readonly parsed: unknown | null;
    readonly textSnippet: string;
  }> {
    const jwt = getJwt();
    const knownSecrets = [credentials.privateKey, jwt.token];
    const url = `${apiBaseUrl}${params.path}`;

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: params.method,
        headers: {
          Authorization: `Bearer ${jwt.token}`,
          Accept: "application/json",
          ...(params.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
        ...(clientOptions.timeoutMs !== undefined ? { timeoutMs: clientOptions.timeoutMs } : {}),
        ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
        sleep,
      });
    } catch (error) {
      throw wrapAscTransportError(error, params.stage, knownSecrets);
    }

    const { parsed, textSnippet } = await safeReadJsonOrText(response, knownSecrets);
    if (!response.ok) {
      throw mapAscHttpError({
        status: response.status,
        stage: params.stage,
        parsedBody: parsed,
        textSnippet,
        knownSecrets,
      });
    }

    return { status: response.status, parsed, textSnippet };
  }

  async function resolveAppId(stage: AscLifecycleStage = "config"): Promise<string> {
    if (cachedAppId !== null) {
      return cachedAppId;
    }
    if (credentials.bundleId === undefined) {
      throw new AscAdapterError({
        code: "MISSING_APPLE_APP_ID",
        stage,
        actionRequired: "agent",
        message: "Apple App Store Connect appId or bundleId is required.",
        nextStep:
          "Set ASC_APP_ID or ASC_BUNDLE_ID in .env (or stores.apple.bundleId in agent-fastlane.config.json).",
      });
    }

    const { parsed } = await ascRequest({
      method: "GET",
      path: `/v1/apps?filter[bundleId]=${encodeURIComponent(credentials.bundleId)}&limit=1`,
      stage,
    });

    const parsedApps = AscAppsListResponseSchema.safeParse(parsed);
    const app = parsedApps.success ? parsedApps.data.data[0] : undefined;
    if (app === undefined) {
      throw new AscAdapterError({
        code: "MISSING_FIRST_LISTING",
        stage,
        actionRequired: "human",
        message: `No App Store Connect app found for bundleId "${credentials.bundleId}".`,
        nextStep:
          "Register the app bundleId and create the initial App record in App Store Connect before uploading.",
      });
    }

    cachedAppId = app.id;
    return app.id;
  }

  async function lookupBuildId(
    appId: string,
    buildNumber: string | undefined,
    stage: AscLifecycleStage,
  ): Promise<{
    readonly id: string;
    readonly version: string | null;
    readonly processingState: string | null;
  } | null> {
    const filterVersion =
      buildNumber !== undefined ? `&filter[version]=${encodeURIComponent(buildNumber)}` : "";
    const { parsed } = await ascRequest({
      method: "GET",
      path: `/v1/builds?filter[app]=${encodeURIComponent(appId)}${filterVersion}&limit=1`,
      stage,
    });
    const parsedBuilds = AscBuildsListResponseSchema.safeParse(parsed);
    const build = parsedBuilds.success ? parsedBuilds.data.data[0] : undefined;
    if (build === undefined) {
      return null;
    }
    return {
      id: build.id,
      version: build.attributes?.version ?? null,
      processingState: build.attributes?.processingState ?? null,
    };
  }

  async function uploadBuild(options: AscUploadOptions): Promise<AscUploadResult> {
    const platform: ApplePlatform = options.platform ?? "IOS";
    const { bytes, artifactPath, fileName } = loadAppleArtifactBytes(options, platform);
    const versionName = options.versionName?.trim();
    const buildNumber = options.buildNumber?.trim();

    if (!options.dryRun && (!versionName || !buildNumber)) {
      throw new AscAdapterError({
        code: "MISSING_BUILD_METADATA",
        stage: "upload",
        actionRequired: "agent",
        message:
          "App Store Connect buildUploads requires versionName (CFBundleShortVersionString) and buildNumber (CFBundleVersion).",
        nextStep:
          "Pass --version-name <semver> and --build-number <build> to `agent-fastlane deploy`.",
      });
    }

    const effectiveVersion = versionName || "0.0.0";
    const effectiveBuild = buildNumber || "1";
    const uti = platform === "MAC_OS" ? "com.apple.pkg" : "com.apple.ipa";
    const previewAppId = cachedAppId ?? "dry-run-app-id";

    const buildUploadPayload = {
      data: {
        type: "buildUploads",
        attributes: {
          cfBundleShortVersionString: effectiveVersion,
          cfBundleVersion: effectiveBuild,
          platform,
        },
        relationships: {
          app: {
            data: {
              type: "apps",
              id: previewAppId,
            },
          },
        },
      },
    };

    if (options.dryRun) {
      validateAuthReadiness();
      return {
        ok: true,
        dryRun: true,
        stage: "upload",
        status: "DRY_RUN_OK",
        appId: previewAppId,
        bundleId: credentials.bundleId ?? null,
        platform,
        versionName: effectiveVersion,
        buildNumber: effectiveBuild,
        buildUploadId: null,
        buildUploadFileId: null,
        buildId: null,
        uploadState: null,
        chunksUploaded: 0,
        polledAttempts: 0,
        requestPreview: {
          createUpload: {
            method: "POST",
            url: `${apiBaseUrl}/v1/buildUploads`,
            headers: {
              Authorization: `Bearer ${REDACTED}`,
              "Content-Type": "application/json",
            },
            body: buildUploadPayload,
          },
          createFile: {
            method: "POST",
            url: `${apiBaseUrl}/v1/buildUploadFiles`,
            fileName,
            fileSize: bytes.byteLength,
            uti,
          },
          commitFile: {
            method: "PATCH",
            url: `${apiBaseUrl}/v1/buildUploadFiles/{buildUploadFileId}`,
          },
          artifactPath,
        },
      };
    }

    const appId = await resolveAppId("upload");
    const createUploadRes = await ascRequest({
      method: "POST",
      path: "/v1/buildUploads",
      stage: "upload",
      body: {
        data: {
          type: "buildUploads",
          attributes: {
            cfBundleShortVersionString: effectiveVersion,
            cfBundleVersion: effectiveBuild,
            platform,
          },
          relationships: {
            app: {
              data: {
                type: "apps",
                id: appId,
              },
            },
          },
        },
      },
    });

    const parsedUpload = AscBuildUploadResponseSchema.safeParse(createUploadRes.parsed);
    if (!parsedUpload.success) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "upload",
        actionRequired: "agent",
        statusCode: createUploadRes.status,
        message: "App Store Connect POST /v1/buildUploads returned an unexpected payload.",
        nextStep: "Inspect App Store Connect response and retry.",
      });
    }
    const buildUploadId = parsedUpload.data.data.id;

    const createFileRes = await ascRequest({
      method: "POST",
      path: "/v1/buildUploadFiles",
      stage: "upload",
      body: {
        data: {
          type: "buildUploadFiles",
          attributes: {
            fileName,
            fileSize: bytes.byteLength,
            assetType: "ASSET",
            uti,
          },
          relationships: {
            buildUpload: {
              data: {
                type: "buildUploads",
                id: buildUploadId,
              },
            },
          },
        },
      },
    });

    const parsedFile = AscBuildUploadFileResponseSchema.safeParse(createFileRes.parsed);
    if (!parsedFile.success) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "upload",
        actionRequired: "agent",
        statusCode: createFileRes.status,
        message: "App Store Connect POST /v1/buildUploadFiles returned an unexpected payload.",
        nextStep: "Inspect App Store Connect response and retry.",
      });
    }
    const buildUploadFileId = parsedFile.data.data.id;
    const uploadOperations = parsedFile.data.data.attributes?.uploadOperations ?? [];
    const chunksUploaded = await executeUploadOperations({
      bytes,
      uploadOperations,
      stage: "upload",
      errorMessagePrefix: "App Store Connect presigned chunk upload failed",
      nextStep: "Retry the .ipa build upload.",
    });

    await ascRequest({
      method: "PATCH",
      path: `/v1/buildUploadFiles/${encodeURIComponent(buildUploadFileId)}`,
      stage: "upload",
      body: {
        data: {
          id: buildUploadFileId,
          type: "buildUploadFiles",
          attributes: {
            uploaded: true,
          },
        },
      },
    });

    let uploadState = parsedUpload.data.data.attributes?.state?.state ?? "PROCESSING";
    let buildId = parsedUpload.data.data.relationships?.build?.data?.id ?? null;
    let polledAttempts = 0;
    const waitForProcessing = options.waitForProcessing ?? true;

    if (uploadState !== "COMPLETE" && waitForProcessing) {
      const maxAttempts = Math.max(
        1,
        Math.trunc(options.maxPollAttempts ?? DEFAULT_ASC_MAX_POLL_ATTEMPTS),
      );
      const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_ASC_POLL_INTERVAL_MS);

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await sleep(pollIntervalMs);
        polledAttempts = attempt;
        const pollRes = await ascRequest({
          method: "GET",
          path: `/v1/buildUploads/${encodeURIComponent(buildUploadId)}`,
          stage: "upload",
        });
        const polledUpload = AscBuildUploadResponseSchema.safeParse(pollRes.parsed);
        if (!polledUpload.success) {
          continue;
        }
        uploadState = polledUpload.data.data.attributes?.state?.state ?? uploadState;
        buildId = polledUpload.data.data.relationships?.build?.data?.id ?? buildId;

        if (uploadState === "COMPLETE") {
          break;
        }
        if (uploadState === "FAILED") {
          throw new AscAdapterError({
            code: "UPLOAD_FAILED",
            stage: "upload",
            actionRequired: "agent",
            message: "App Store Connect build processing reported state=FAILED.",
            nextStep: "Inspect signing, Info.plist, and Xcode archive settings before rebuilding.",
            details: {
              buildUploadId,
              errors: polledUpload.data.data.attributes?.state?.errors ?? [],
            },
          });
        }
      }

      if (uploadState !== "COMPLETE") {
        throw new AscAdapterError({
          code: "UPLOAD_TIMEOUT",
          stage: "upload",
          actionRequired: "agent",
          message: `Timed out waiting for App Store Connect build processing after ${polledAttempts} poll attempts.`,
          nextStep: "Run `agent-fastlane status --stores apple --json` to check build processing.",
          details: { buildUploadId, uploadState, polledAttempts },
        });
      }
    }

    if (buildId === null && uploadState === "COMPLETE") {
      const foundBuild = await lookupBuildId(appId, effectiveBuild, "upload");
      buildId = foundBuild?.id ?? null;
    }

    return {
      ok: true,
      dryRun: false,
      stage: "upload",
      status: uploadState === "COMPLETE" ? "UPLOADED" : "UPLOAD_IN_PROGRESS",
      appId,
      bundleId: credentials.bundleId ?? null,
      platform,
      versionName: effectiveVersion,
      buildNumber: effectiveBuild,
      buildUploadId,
      buildUploadFileId,
      buildId,
      uploadState,
      chunksUploaded,
      polledAttempts,
    };
  }

  async function upsertBetaNotes(buildId: string, locale: string, whatsNew: string): Promise<void> {
    const listRes = await ascRequest({
      method: "GET",
      path: `/v1/builds/${encodeURIComponent(buildId)}/betaBuildLocalizations`,
      stage: "publish",
    });
    const list = AscSimpleListResponseSchema.safeParse(listRes.parsed);
    const existing = list.success
      ? list.data.data.find((item) => item.attributes?.locale === locale)
      : undefined;

    if (existing !== undefined) {
      await ascRequest({
        method: "PATCH",
        path: `/v1/betaBuildLocalizations/${encodeURIComponent(existing.id)}`,
        stage: "publish",
        body: {
          data: {
            id: existing.id,
            type: "betaBuildLocalizations",
            attributes: { whatsNew },
          },
        },
      });
      return;
    }

    await ascRequest({
      method: "POST",
      path: "/v1/betaBuildLocalizations",
      stage: "publish",
      body: {
        data: {
          type: "betaBuildLocalizations",
          attributes: { locale, whatsNew },
          relationships: {
            build: { data: { type: "builds", id: buildId } },
          },
        },
      },
    });
  }

  async function upsertAppStoreVersionNotes(
    versionId: string,
    locale: string,
    whatsNew: string,
  ): Promise<void> {
    const listRes = await ascRequest({
      method: "GET",
      path: `/v1/appStoreVersions/${encodeURIComponent(versionId)}/appStoreVersionLocalizations`,
      stage: "publish",
    });
    const list = AscSimpleListResponseSchema.safeParse(listRes.parsed);
    const existing = list.success
      ? list.data.data.find((item) => item.attributes?.locale === locale)
      : undefined;

    if (existing !== undefined) {
      await ascRequest({
        method: "PATCH",
        path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(existing.id)}`,
        stage: "publish",
        body: {
          data: {
            id: existing.id,
            type: "appStoreVersionLocalizations",
            attributes: { whatsNew },
          },
        },
      });
      return;
    }

    await ascRequest({
      method: "POST",
      path: "/v1/appStoreVersionLocalizations",
      stage: "publish",
      body: {
        data: {
          type: "appStoreVersionLocalizations",
          attributes: { locale, whatsNew },
          relationships: {
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      },
    });
  }

  async function upsertReviewNotes(versionId: string, notes: string): Promise<void> {
    const detailRes = await ascRequest({
      method: "GET",
      path: `/v1/appStoreVersions/${encodeURIComponent(versionId)}/appStoreReviewDetail`,
      stage: "publish",
    });
    const existing = AscSingleDataOptionalResponseSchema.safeParse(detailRes.parsed);
    const existingId = existing.success ? existing.data.data?.id : undefined;

    if (existingId !== undefined) {
      await ascRequest({
        method: "PATCH",
        path: `/v1/appStoreReviewDetails/${encodeURIComponent(existingId)}`,
        stage: "publish",
        body: {
          data: {
            id: existingId,
            type: "appStoreReviewDetails",
            attributes: { notes },
          },
        },
      });
      return;
    }

    await ascRequest({
      method: "POST",
      path: "/v1/appStoreReviewDetails",
      stage: "publish",
      body: {
        data: {
          type: "appStoreReviewDetails",
          attributes: { notes },
          relationships: {
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      },
    });
  }

  async function submitRelease(options: AscPublishOptions = {}): Promise<AscPublishResult> {
    const distribution: AppleDistribution = options.distribution ?? "appstore";
    const platform: ApplePlatform = options.platform ?? "IOS";
    const locale = options.locale ?? defaultLocale;
    const releaseNotes = options.releaseNotes?.trim();
    const approvalNotes = options.approvalNotes?.trim();
    const hasReleaseNotes = Boolean(releaseNotes && releaseNotes.length > 0);
    const hasApprovalNotes = Boolean(approvalNotes && approvalNotes.length > 0);
    const versionName = options.versionName?.trim() || null;

    if (options.dryRun) {
      validateAuthReadiness();
      const previewAppId = cachedAppId ?? "dry-run-app-id";
      const previewBuildId = options.buildId ?? "dry-run-build-id";
      const steps: {
        readonly method: "POST" | "PATCH";
        readonly url: string;
        readonly body: Record<string, unknown>;
      }[] =
        distribution === "testflight"
          ? [
              ...(hasReleaseNotes
                ? [
                    {
                      method: "POST" as const,
                      url: `${apiBaseUrl}/v1/betaBuildLocalizations`,
                      body: {
                        data: {
                          type: "betaBuildLocalizations",
                          attributes: { locale, whatsNew: releaseNotes },
                          relationships: {
                            build: { data: { type: "builds", id: previewBuildId } },
                          },
                        },
                      },
                    },
                  ]
                : []),
              ...(options.betaGroupIds !== undefined && options.betaGroupIds.length > 0
                ? [
                    {
                      method: "POST" as const,
                      url: `${apiBaseUrl}/v1/builds/${previewBuildId}/relationships/betaGroups`,
                      body: {
                        data: options.betaGroupIds.map((id) => ({ type: "betaGroups", id })),
                      },
                    },
                  ]
                : []),
            ]
          : [
              {
                method: "POST",
                url: `${apiBaseUrl}/v1/appStoreVersions`,
                body: {
                  data: {
                    type: "appStoreVersions",
                    attributes: { platform, versionString: versionName ?? "1.0.0" },
                    relationships: { app: { data: { type: "apps", id: previewAppId } } },
                  },
                },
              },
              {
                method: "PATCH",
                url: `${apiBaseUrl}/v1/appStoreVersions/{versionId}/relationships/build`,
                body: { data: { type: "builds", id: previewBuildId } },
              },
              {
                method: "POST",
                url: `${apiBaseUrl}/v1/reviewSubmissions`,
                body: {
                  data: {
                    type: "reviewSubmissions",
                    attributes: { platform },
                    relationships: { app: { data: { type: "apps", id: previewAppId } } },
                  },
                },
              },
              {
                method: "PATCH",
                url: `${apiBaseUrl}/v1/reviewSubmissions/{reviewSubmissionId}`,
                body: {
                  data: {
                    id: "{reviewSubmissionId}",
                    type: "reviewSubmissions",
                    attributes: { submitted: true },
                  },
                },
              },
            ];

      return {
        ok: true,
        dryRun: true,
        stage: "publish",
        status: "DRY_RUN_OK",
        appId: previewAppId,
        platform,
        distribution,
        versionName,
        buildId: previewBuildId,
        appStoreVersionId: null,
        reviewSubmissionId: null,
        releaseNotesIncluded: hasReleaseNotes,
        approvalNotesIncluded: hasApprovalNotes,
        requestPreview: {
          distribution,
          steps,
        },
      };
    }

    const appId = await resolveAppId("publish");
    let buildId = options.buildId ?? null;
    if (buildId === null) {
      const found = await lookupBuildId(appId, options.buildNumber, "publish");
      buildId = found?.id ?? null;
    }

    if (buildId === null) {
      throw new AscAdapterError({
        code: "PUBLISH_REJECTED",
        stage: "publish",
        actionRequired: "agent",
        message: "No processed App Store Connect build found to attach to the release.",
        nextStep: "Upload the .ipa build first and wait for processing before submitting.",
      });
    }

    if (distribution === "testflight") {
      if (hasReleaseNotes && releaseNotes !== undefined) {
        await upsertBetaNotes(buildId, locale, releaseNotes);
      }
      if (options.betaGroupIds !== undefined && options.betaGroupIds.length > 0) {
        await ascRequest({
          method: "POST",
          path: `/v1/builds/${encodeURIComponent(buildId)}/relationships/betaGroups`,
          stage: "publish",
          body: {
            data: options.betaGroupIds.map((id) => ({ type: "betaGroups", id })),
          },
        });
      }

      return {
        ok: true,
        dryRun: false,
        stage: "publish",
        status: "TESTFLIGHT_DISTRIBUTED",
        appId,
        platform,
        distribution,
        versionName,
        buildId,
        appStoreVersionId: null,
        reviewSubmissionId: null,
        releaseNotesIncluded: hasReleaseNotes,
        approvalNotesIncluded: false,
      };
    }

    if (versionName === null) {
      throw new AscAdapterError({
        code: "MISSING_BUILD_METADATA",
        stage: "publish",
        actionRequired: "agent",
        message: "App Store submission requires versionName (CFBundleShortVersionString).",
        nextStep: "Pass --version-name <version> when submitting to App Store review.",
      });
    }

    const versionsRes = await ascRequest({
      method: "GET",
      path: `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?filter[platform]=${encodeURIComponent(platform)}&filter[appStoreState]=PREPARE_FOR_SUBMISSION,DEVELOPER_REJECTED,REJECTED,INVALID_BINARY`,
      stage: "publish",
    });
    const versionsList = AscVersionsListResponseSchema.safeParse(versionsRes.parsed);
    const existingVersion = versionsList.success
      ? versionsList.data.data.find((v) => v.attributes?.versionString === versionName)
      : undefined;

    let appStoreVersionId: string;
    if (existingVersion !== undefined) {
      appStoreVersionId = existingVersion.id;
    } else {
      const createdVersionRes = await ascRequest({
        method: "POST",
        path: "/v1/appStoreVersions",
        stage: "publish",
        body: {
          data: {
            type: "appStoreVersions",
            attributes: {
              platform,
              versionString: versionName,
            },
            relationships: {
              app: {
                data: { type: "apps", id: appId },
              },
            },
          },
        },
      });
      const createdVersion = AscVersionResponseSchema.safeParse(createdVersionRes.parsed);
      if (!createdVersion.success) {
        throw new AscAdapterError({
          code: "ASC_API_ERROR",
          stage: "publish",
          actionRequired: "agent",
          statusCode: createdVersionRes.status,
          message: "App Store Connect POST /v1/appStoreVersions returned an unexpected payload.",
          nextStep: "Inspect App Store Connect version creation response and retry.",
        });
      }
      appStoreVersionId = createdVersion.data.data.id;
    }

    await ascRequest({
      method: "PATCH",
      path: `/v1/appStoreVersions/${encodeURIComponent(appStoreVersionId)}/relationships/build`,
      stage: "publish",
      body: {
        data: {
          type: "builds",
          id: buildId,
        },
      },
    });

    if (hasReleaseNotes && releaseNotes !== undefined) {
      await upsertAppStoreVersionNotes(appStoreVersionId, locale, releaseNotes);
    }

    if (hasApprovalNotes && approvalNotes !== undefined) {
      await upsertReviewNotes(appStoreVersionId, approvalNotes);
    }

    const reviewSubRes = await ascRequest({
      method: "POST",
      path: "/v1/reviewSubmissions",
      stage: "publish",
      body: {
        data: {
          type: "reviewSubmissions",
          attributes: { platform },
          relationships: {
            app: {
              data: { type: "apps", id: appId },
            },
          },
        },
      },
    });
    const createdSub = AscReviewSubmissionResponseSchema.safeParse(reviewSubRes.parsed);
    if (!createdSub.success) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "publish",
        actionRequired: "agent",
        statusCode: reviewSubRes.status,
        message: "App Store Connect POST /v1/reviewSubmissions returned an unexpected payload.",
        nextStep: "Inspect App Store Connect review submission state and retry.",
      });
    }
    const reviewSubmissionId = createdSub.data.data.id;

    await ascRequest({
      method: "POST",
      path: "/v1/reviewSubmissionItems",
      stage: "publish",
      body: {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: {
              data: { type: "reviewSubmissions", id: reviewSubmissionId },
            },
            appStoreVersion: {
              data: { type: "appStoreVersions", id: appStoreVersionId },
            },
          },
        },
      },
    });

    const submittedRes = await ascRequest({
      method: "PATCH",
      path: `/v1/reviewSubmissions/${encodeURIComponent(reviewSubmissionId)}`,
      stage: "publish",
      body: {
        data: {
          id: reviewSubmissionId,
          type: "reviewSubmissions",
          attributes: {
            submitted: true,
          },
        },
      },
    });
    const submitted = AscReviewSubmissionResponseSchema.safeParse(submittedRes.parsed);
    const reviewState = submitted.success ? (submitted.data.data.attributes?.state ?? null) : null;

    return {
      ok: true,
      dryRun: false,
      stage: "publish",
      status: normalizeAscStatus({ reviewSubmissionState: reviewState ?? "WAITING_FOR_REVIEW" }),
      appId,
      platform,
      distribution,
      versionName,
      buildId,
      appStoreVersionId,
      reviewSubmissionId,
      releaseNotesIncluded: hasReleaseNotes,
      approvalNotesIncluded: hasApprovalNotes,
    };
  }

  async function fetchStatus(options: AscFetchStatusOptions = {}): Promise<AscFetchStatusResult> {
    const platform: ApplePlatform = options.platform ?? "IOS";
    const appId = await resolveAppId("status");

    const [versionsRes, buildsRes, submissionsRes] = await Promise.all([
      ascRequest({
        method: "GET",
        path: `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?filter[platform]=${encodeURIComponent(platform)}&limit=1`,
        stage: "status",
      }),
      ascRequest({
        method: "GET",
        path: `/v1/builds?filter[app]=${encodeURIComponent(appId)}&limit=1`,
        stage: "status",
      }),
      ascRequest({
        method: "GET",
        path: `/v1/reviewSubmissions?filter[app]=${encodeURIComponent(appId)}&limit=1`,
        stage: "status",
      }),
    ]);

    const versionsParsed = AscVersionsListResponseSchema.safeParse(versionsRes.parsed);
    const latestVersion = versionsParsed.success ? versionsParsed.data.data[0] : undefined;
    const buildsParsed = AscBuildsListResponseSchema.safeParse(buildsRes.parsed);
    const latestBuild = buildsParsed.success ? buildsParsed.data.data[0] : undefined;
    const submissionsParsed = AscReviewSubmissionsListResponseSchema.safeParse(
      submissionsRes.parsed,
    );
    const latestSubmission = submissionsParsed.success ? submissionsParsed.data.data[0] : undefined;

    const appStoreState =
      latestVersion?.attributes?.appStoreState ??
      latestVersion?.attributes?.appVersionState ??
      null;
    const reviewSubmissionState = latestSubmission?.attributes?.state ?? null;
    const latestBuildProcessingState = latestBuild?.attributes?.processingState ?? null;

    return {
      ok: true,
      stage: "status",
      status: normalizeAscStatus({
        appStoreState,
        reviewSubmissionState,
        buildProcessingState: latestBuildProcessingState,
      }),
      appId,
      bundleId: credentials.bundleId ?? null,
      platform,
      latestBuildId: latestBuild?.id ?? null,
      latestBuildVersion: latestBuild?.attributes?.version ?? null,
      latestBuildProcessingState,
      appStoreVersionId: latestVersion?.id ?? null,
      appStoreVersionString: latestVersion?.attributes?.versionString ?? null,
      appStoreState,
      reviewSubmissionId: latestSubmission?.id ?? null,
      reviewSubmissionState,
      checkedAt: new Date(nowMs()).toISOString(),
    };
  }

  async function executeUploadOperations(params: {
    readonly bytes: Uint8Array;
    readonly uploadOperations: readonly z.infer<typeof AscUploadOperationSchema>[];
    readonly stage: AscLifecycleStage;
    readonly errorMessagePrefix: string;
    readonly nextStep: string;
  }): Promise<number> {
    let chunksUploaded = 0;
    for (const op of params.uploadOperations) {
      const end = Math.min(params.bytes.byteLength, op.offset + op.length);
      const chunk = params.bytes.subarray(op.offset, end);
      const opHeaders: Record<string, string> = {};
      for (const h of op.requestHeaders ?? []) {
        opHeaders[h.name] = h.value;
      }

      let chunkResponse: Response;
      try {
        chunkResponse = await fetchWithRetry(op.url, {
          method: op.method.toUpperCase(),
          headers: opHeaders,
          body: Buffer.from(chunk),
          timeoutMs: Math.max(clientOptions.timeoutMs ?? 30_000, 30_000),
          ...(clientOptions.fetchImpl !== undefined ? { fetchImpl: clientOptions.fetchImpl } : {}),
          sleep,
        });
      } catch (error) {
        throw wrapAscTransportError(error, params.stage, [credentials.privateKey]);
      }

      if (!chunkResponse.ok) {
        await chunkResponse.body?.cancel().catch(() => undefined);
        throw new AscAdapterError({
          code: "UPLOAD_FAILED",
          stage: params.stage,
          actionRequired: "agent",
          statusCode: chunkResponse.status,
          message: `${params.errorMessagePrefix} (HTTP ${chunkResponse.status}).`,
          nextStep: params.nextStep,
          details: { chunkOffset: op.offset, chunkLength: op.length },
        });
      }
      await chunkResponse.body?.cancel().catch(() => undefined);
      chunksUploaded += 1;
    }
    return chunksUploaded;
  }

  async function syncMetadata(options: AscMetadataSyncOptions): Promise<AscMetadataSyncResult> {
    const platform: ApplePlatform = options.platform ?? "IOS";
    if (options.dryRun) {
      validateAuthReadiness();
      const diffs: AscMetadataLocaleDiff[] = options.locales.map((loc) => {
        const changedFields: string[] = [];
        const hasInfo =
          loc.name !== undefined ||
          loc.subtitle !== undefined ||
          loc.privacyPolicyUrl !== undefined;
        const hasVersion =
          loc.description !== undefined ||
          loc.keywords !== undefined ||
          loc.promotionalText !== undefined ||
          loc.whatsNew !== undefined ||
          loc.supportUrl !== undefined ||
          loc.marketingUrl !== undefined;

        if (loc.name !== undefined) changedFields.push("name");
        if (loc.subtitle !== undefined) changedFields.push("subtitle");
        if (loc.privacyPolicyUrl !== undefined) changedFields.push("privacyPolicyUrl");
        if (loc.description !== undefined) changedFields.push("description");
        if (loc.keywords !== undefined) changedFields.push("keywords");
        if (loc.promotionalText !== undefined) changedFields.push("promotionalText");
        if (loc.whatsNew !== undefined) changedFields.push("whatsNew");
        if (loc.supportUrl !== undefined) changedFields.push("supportUrl");
        if (loc.marketingUrl !== undefined) changedFields.push("marketingUrl");

        const screenshots: Record<string, AscMetadataScreenshotDiff> = {};
        for (const [displayType, assets] of Object.entries(loc.screenshots)) {
          screenshots[displayType] = {
            uploaded: assets.length,
            deleted: 0,
            unchanged: 0,
          };
        }

        return {
          locale: loc.locale,
          appInfoAction: hasInfo ? "planned" : "unchanged",
          versionAction: hasVersion ? "planned" : "unchanged",
          changedFields,
          screenshots,
        };
      });

      const screenshotsUploaded = diffs.reduce(
        (acc, diff) =>
          acc + Object.values(diff.screenshots).reduce((sum, item) => sum + item.uploaded, 0),
        0,
      );

      return {
        ok: true,
        dryRun: true,
        stage: "metadata",
        status: "DRY_RUN_OK",
        appId: credentials.appId ?? null,
        appStoreVersionId: null,
        appInfoId: null,
        localesUpdated: diffs.filter((d) => d.changedFields.length > 0).length,
        screenshotsUploaded,
        screenshotsDeleted: 0,
        diffs,
      };
    }

    const appId = await resolveAppId();

    const appInfosRes = await ascRequest({
      method: "GET",
      path: `/v1/apps/${encodeURIComponent(appId)}/appInfos?limit=20`,
      stage: "metadata",
    });
    const parsedAppInfos = AscSimpleListResponseSchema.safeParse(appInfosRes.parsed);
    if (!parsedAppInfos.success || parsedAppInfos.data.data.length === 0) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "metadata",
        actionRequired: "agent",
        statusCode: appInfosRes.status,
        message: "App Store Connect returned no appInfos for this app.",
        nextStep: "Ensure the app has an initialized App Info record in App Store Connect.",
      });
    }
    const appInfoId = parsedAppInfos.data.data[0]?.id;
    if (appInfoId === undefined) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "metadata",
        actionRequired: "agent",
        message: "Unable to resolve appInfoId from App Store Connect.",
        nextStep: "Verify the app exists in App Store Connect.",
      });
    }

    const versionsRes = await ascRequest({
      method: "GET",
      path: `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?filter[platform]=${encodeURIComponent(platform)}&limit=20`,
      stage: "metadata",
    });
    const parsedVersions = AscVersionsListResponseSchema.safeParse(versionsRes.parsed);
    if (!parsedVersions.success) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "metadata",
        actionRequired: "agent",
        statusCode: versionsRes.status,
        message: "App Store Connect appStoreVersions list returned an unexpected payload.",
        nextStep: "Retry metadata sync.",
      });
    }

    const editableStates = new Set([
      "PREPARE_FOR_SUBMISSION",
      "DEVELOPER_REJECTED",
      "REJECTED",
      "METADATA_REJECTED",
      "WAITING_FOR_REVIEW",
    ]);
    let targetVersion =
      options.versionString !== undefined
        ? parsedVersions.data.data.find(
            (v) => v.attributes?.versionString === options.versionString,
          )
        : (parsedVersions.data.data.find((v) =>
            editableStates.has(v.attributes?.appStoreState ?? v.attributes?.appVersionState ?? ""),
          ) ?? parsedVersions.data.data[0]);

    if (targetVersion === undefined && options.versionString !== undefined) {
      const createdVer = await ascRequest({
        method: "POST",
        path: "/v1/appStoreVersions",
        stage: "metadata",
        body: {
          data: {
            type: "appStoreVersions",
            attributes: {
              platform,
              versionString: options.versionString,
            },
            relationships: {
              app: { data: { type: "apps", id: appId } },
            },
          },
        },
      });
      const parsedCreated = AscVersionResponseSchema.safeParse(createdVer.parsed);
      if (!parsedCreated.success) {
        throw new AscAdapterError({
          code: "ASC_API_ERROR",
          stage: "metadata",
          actionRequired: "agent",
          statusCode: createdVer.status,
          message: "Failed to parse created appStoreVersion response.",
          nextStep: "Verify versionString and retry.",
        });
      }
      targetVersion = parsedCreated.data.data;
    }

    if (targetVersion === undefined) {
      throw new AscAdapterError({
        code: "ASC_API_ERROR",
        stage: "metadata",
        actionRequired: "agent",
        message: `No App Store version found for platform ${platform}.`,
        nextStep: "Pass --version-name <version> or create a version in App Store Connect.",
      });
    }
    const appStoreVersionId = targetVersion.id;

    const infoLocsRes = await ascRequest({
      method: "GET",
      path: `/v1/appInfos/${encodeURIComponent(appInfoId)}/appInfoLocalizations?limit=50`,
      stage: "metadata",
    });
    const parsedInfoLocs = AscSimpleListResponseSchema.safeParse(infoLocsRes.parsed);
    const remoteInfoLocs = new Map(
      (parsedInfoLocs.success ? parsedInfoLocs.data.data : [])
        .filter((item) => typeof item.attributes?.locale === "string")
        .map((item) => [item.attributes?.locale as string, item]),
    );

    const verLocsRes = await ascRequest({
      method: "GET",
      path: `/v1/appStoreVersions/${encodeURIComponent(appStoreVersionId)}/appStoreVersionLocalizations?limit=50`,
      stage: "metadata",
    });
    const parsedVerLocs = AscSimpleListResponseSchema.safeParse(verLocsRes.parsed);
    const remoteVerLocs = new Map(
      (parsedVerLocs.success ? parsedVerLocs.data.data : [])
        .filter((item) => typeof item.attributes?.locale === "string")
        .map((item) => [item.attributes?.locale as string, item]),
    );

    const diffs: AscMetadataLocaleDiff[] = [];
    let localesUpdated = 0;
    let totalScreenshotsUploaded = 0;
    let totalScreenshotsDeleted = 0;

    for (const localeMeta of options.locales) {
      const changedFields: string[] = [];

      const remoteInfo = remoteInfoLocs.get(localeMeta.locale);
      const infoPayload: Record<string, string> = {};
      const infoFields = [
        ["name", localeMeta.name],
        ["subtitle", localeMeta.subtitle],
        ["privacyPolicyUrl", localeMeta.privacyPolicyUrl],
      ] as const;

      for (const [key, localVal] of infoFields) {
        if (localVal !== undefined) {
          const remoteVal = remoteInfo?.attributes?.[key];
          if (localVal !== remoteVal) {
            infoPayload[key] = localVal;
            changedFields.push(key);
          }
        }
      }

      let appInfoAction: AscMetadataLocaleDiff["appInfoAction"] = "unchanged";
      if (Object.keys(infoPayload).length > 0) {
        if (remoteInfo === undefined) {
          appInfoAction = "create";
          await ascRequest({
            method: "POST",
            path: "/v1/appInfoLocalizations",
            stage: "metadata",
            body: {
              data: {
                type: "appInfoLocalizations",
                attributes: {
                  locale: localeMeta.locale,
                  ...infoPayload,
                },
                relationships: {
                  appInfo: { data: { type: "appInfos", id: appInfoId } },
                },
              },
            },
          });
        } else {
          appInfoAction = "update";
          await ascRequest({
            method: "PATCH",
            path: `/v1/appInfoLocalizations/${encodeURIComponent(remoteInfo.id)}`,
            stage: "metadata",
            body: {
              data: {
                type: "appInfoLocalizations",
                id: remoteInfo.id,
                attributes: infoPayload,
              },
            },
          });
        }
      }

      const remoteVer = remoteVerLocs.get(localeMeta.locale);
      const verPayload: Record<string, string> = {};
      const verFields = [
        ["description", localeMeta.description],
        ["keywords", localeMeta.keywords],
        ["promotionalText", localeMeta.promotionalText],
        ["whatsNew", localeMeta.whatsNew],
        ["supportUrl", localeMeta.supportUrl],
        ["marketingUrl", localeMeta.marketingUrl],
      ] as const;

      for (const [key, localVal] of verFields) {
        if (localVal !== undefined) {
          const remoteVal = remoteVer?.attributes?.[key];
          if (localVal !== remoteVal) {
            verPayload[key] = localVal;
            changedFields.push(key);
          }
        }
      }

      let versionAction: AscMetadataLocaleDiff["versionAction"] = "unchanged";
      let verLocId = remoteVer?.id;
      if (
        Object.keys(verPayload).length > 0 ||
        (verLocId === undefined && Object.keys(localeMeta.screenshots).length > 0)
      ) {
        if (verLocId === undefined) {
          versionAction = "create";
          const createdVerLoc = await ascRequest({
            method: "POST",
            path: "/v1/appStoreVersionLocalizations",
            stage: "metadata",
            body: {
              data: {
                type: "appStoreVersionLocalizations",
                attributes: {
                  locale: localeMeta.locale,
                  ...verPayload,
                },
                relationships: {
                  appStoreVersion: {
                    data: { type: "appStoreVersions", id: appStoreVersionId },
                  },
                },
              },
            },
          });
          const parsedVerLoc = AscSingleDataOptionalResponseSchema.safeParse(createdVerLoc.parsed);
          verLocId = parsedVerLoc.success ? parsedVerLoc.data.data?.id : undefined;
        } else {
          versionAction = "update";
          await ascRequest({
            method: "PATCH",
            path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(verLocId)}`,
            stage: "metadata",
            body: {
              data: {
                type: "appStoreVersionLocalizations",
                id: verLocId,
                attributes: verPayload,
              },
            },
          });
        }
      }

      if (appInfoAction !== "unchanged" || versionAction !== "unchanged") {
        localesUpdated += 1;
      }

      const screenshotDiffs: Record<string, AscMetadataScreenshotDiff> = {};
      if (verLocId !== undefined && Object.keys(localeMeta.screenshots).length > 0) {
        const setsRes = await ascRequest({
          method: "GET",
          path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(verLocId)}/appScreenshotSets?limit=50`,
          stage: "metadata",
        });
        const parsedSets = AscSimpleListResponseSchema.safeParse(setsRes.parsed);
        const remoteSets = new Map(
          (parsedSets.success ? parsedSets.data.data : [])
            .filter((item) => typeof item.attributes?.screenshotDisplayType === "string")
            .map((item) => [item.attributes?.screenshotDisplayType as string, item.id]),
        );

        for (const [displayType, localAssets] of Object.entries(localeMeta.screenshots)) {
          let setId = remoteSets.get(displayType);
          if (setId === undefined) {
            const createdSet = await ascRequest({
              method: "POST",
              path: "/v1/appScreenshotSets",
              stage: "metadata",
              body: {
                data: {
                  type: "appScreenshotSets",
                  attributes: { screenshotDisplayType: displayType },
                  relationships: {
                    appStoreVersionLocalization: {
                      data: { type: "appStoreVersionLocalizations", id: verLocId },
                    },
                  },
                },
              },
            });
            const parsedSet = AscSingleDataOptionalResponseSchema.safeParse(createdSet.parsed);
            setId = parsedSet.success ? parsedSet.data.data?.id : undefined;
            if (setId === undefined) {
              throw new AscAdapterError({
                code: "ASC_API_ERROR",
                stage: "metadata",
                actionRequired: "agent",
                statusCode: createdSet.status,
                message: `Failed to create appScreenshotSet for ${displayType}.`,
                nextStep: "Verify displayType and retry.",
              });
            }
          }

          const existingShotsRes = await ascRequest({
            method: "GET",
            path: `/v1/appScreenshotSets/${encodeURIComponent(setId)}/appScreenshots?limit=50`,
            stage: "metadata",
          });
          const parsedShots = AscSimpleListResponseSchema.safeParse(existingShotsRes.parsed);
          const remoteShots = parsedShots.success ? parsedShots.data.data : [];

          const localChecksums = new Set(localAssets.map((a) => a.info.md5));
          const remoteByChecksum = new Map<string, string>();
          let deleted = 0;
          let uploaded = 0;
          let unchanged = 0;

          for (const shot of remoteShots) {
            const checksum =
              typeof shot.attributes?.sourceFileChecksum === "string"
                ? shot.attributes.sourceFileChecksum
                : undefined;
            if (
              checksum !== undefined &&
              localChecksums.has(checksum) &&
              !remoteByChecksum.has(checksum)
            ) {
              remoteByChecksum.set(checksum, shot.id);
            } else {
              await ascRequest({
                method: "DELETE",
                path: `/v1/appScreenshots/${encodeURIComponent(shot.id)}`,
                stage: "metadata",
              });
              deleted += 1;
              totalScreenshotsDeleted += 1;
            }
          }

          const orderedIds: string[] = [];
          for (const asset of localAssets) {
            const existingId = remoteByChecksum.get(asset.info.md5);
            if (existingId !== undefined) {
              orderedIds.push(existingId);
              unchanged += 1;
              continue;
            }

            const bytes = readFileSync(asset.filePath);
            const reserveRes = await ascRequest({
              method: "POST",
              path: "/v1/appScreenshots",
              stage: "metadata",
              body: {
                data: {
                  type: "appScreenshots",
                  attributes: {
                    fileName: asset.fileName,
                    fileSize: bytes.byteLength,
                  },
                  relationships: {
                    appScreenshotSet: {
                      data: { type: "appScreenshotSets", id: setId },
                    },
                  },
                },
              },
            });
            const parsedReserve = AscAppScreenshotResponseSchema.safeParse(reserveRes.parsed);
            if (!parsedReserve.success) {
              throw new AscAdapterError({
                code: "ASC_API_ERROR",
                stage: "metadata",
                actionRequired: "agent",
                statusCode: reserveRes.status,
                message:
                  "App Store Connect POST /v1/appScreenshots returned an unexpected payload.",
                nextStep: "Inspect screenshot asset and retry.",
              });
            }

            const screenshotId = parsedReserve.data.data.id;
            const uploadOperations = parsedReserve.data.data.attributes?.uploadOperations ?? [];
            await executeUploadOperations({
              bytes,
              uploadOperations,
              stage: "metadata",
              errorMessagePrefix: `App Store Connect screenshot chunk upload failed for ${asset.fileName}`,
              nextStep: "Retry metadata screenshot sync.",
            });

            await ascRequest({
              method: "PATCH",
              path: `/v1/appScreenshots/${encodeURIComponent(screenshotId)}`,
              stage: "metadata",
              body: {
                data: {
                  id: screenshotId,
                  type: "appScreenshots",
                  attributes: {
                    uploaded: true,
                    sourceFileChecksum: asset.info.md5,
                  },
                },
              },
            });

            orderedIds.push(screenshotId);
            uploaded += 1;
            totalScreenshotsUploaded += 1;
          }

          if ((uploaded > 0 || deleted > 0) && orderedIds.length > 0) {
            await ascRequest({
              method: "PATCH",
              path: `/v1/appScreenshotSets/${encodeURIComponent(setId)}/relationships/appScreenshots`,
              stage: "metadata",
              body: {
                data: orderedIds.map((id) => ({ type: "appScreenshots", id })),
              },
            });
          }

          screenshotDiffs[displayType] = { uploaded, deleted, unchanged };
        }
      }

      diffs.push({
        locale: localeMeta.locale,
        appInfoAction,
        versionAction,
        changedFields,
        screenshots: screenshotDiffs,
      });
    }

    return {
      ok: true,
      dryRun: false,
      stage: "metadata",
      status: "METADATA_SYNCED",
      appId,
      appStoreVersionId,
      appInfoId,
      localesUpdated,
      screenshotsUploaded: totalScreenshotsUploaded,
      screenshotsDeleted: totalScreenshotsDeleted,
      diffs,
    };
  }

  return {
    getJwt,
    validateAuthReadiness,
    resolveAppId,
    uploadBuild,
    submitRelease,
    syncMetadata,
    fetchStatus,
  };
}
