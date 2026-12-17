import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
  type ResolvedEdgeCredentials,
  resolveEdgeCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import type { EdgeStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";
import { scrubKnownSecrets } from "./cws-v2.js";

export const EDGE_API_BASE_URL = "https://api.addons.microsoftedge.microsoft.com";
export const DEFAULT_EDGE_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_EDGE_MAX_POLL_ATTEMPTS = 10;

export type EdgeLifecycleStage = "config" | "upload" | "publish" | "status";

export type EdgeErrorCode =
  | "MISSING_CREDENTIALS"
  | "AUTH_FAILED"
  | "MISSING_FIRST_LISTING"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "UPLOAD_FAILED"
  | "UPLOAD_TIMEOUT"
  | "PUBLISH_REJECTED"
  | "RATE_LIMITED"
  | "EDGE_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

export const EdgeOperationStatusSchema = z.enum(["InProgress", "Succeeded", "Failed"]);
export type EdgeOperationStatus = z.infer<typeof EdgeOperationStatusSchema>;

const EdgeOperationErrorItemSchema = z
  .object({
    message: z.string().optional(),
    code: z.string().optional(),
    errorCode: z.string().optional(),
  })
  .passthrough();

const EdgeOperationResponseSchema = z
  .object({
    id: z.string().optional(),
    createdTime: z.string().optional(),
    lastUpdatedTime: z.string().optional(),
    status: z.string().optional(),
    message: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
    errors: z.array(EdgeOperationErrorItemSchema).nullable().optional(),
  })
  .passthrough();

const EdgeErrorPayloadSchema = z
  .object({
    message: z.string().optional(),
    errorCode: z.string().optional(),
    code: z.string().optional(),
    errors: z.array(EdgeOperationErrorItemSchema).optional(),
    error: z
      .union([
        z.string(),
        z
          .object({
            code: z.string().optional(),
            message: z.string().optional(),
          })
          .passthrough(),
      ])
      .optional(),
  })
  .passthrough();

export type EdgeAuthCredentials = Extract<ResolvedEdgeCredentials, { readonly ok: true }>;

export interface EdgeUploadRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "X-ClientID": string;
    readonly "Content-Type": "application/zip";
  };
  readonly artifactPath: string | null;
  readonly byteLength: number;
}

export interface EdgeUploadResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "upload";
  readonly status: "UPLOADED" | "UPLOAD_IN_PROGRESS" | "DRY_RUN_OK";
  readonly productId: string;
  readonly operationId: string | null;
  readonly operationStatus: string | null;
  readonly polledAttempts: number;
  readonly requestPreview?: EdgeUploadRequestPreview;
}

export interface EdgePublishRequestPreview {
  readonly method: "POST";
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
    readonly "X-ClientID": string;
    readonly "Content-Type": "application/json";
  };
  readonly body: {
    readonly notes?: string;
  };
}

export interface EdgePublishResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly stage: "publish";
  readonly status: string;
  readonly productId: string;
  readonly operationId: string | null;
  readonly operationStatus: string | null;
  readonly message: string | null;
  readonly polledAttempts: number;
  readonly requestPreview?: EdgePublishRequestPreview;
}

export interface EdgeFetchStatusOptions {
  readonly operationId?: string;
  readonly kind?: "upload" | "publish";
}

export interface EdgeFetchStatusResult {
  readonly ok: true;
  readonly stage: "status";
  readonly status: string;
  readonly productId: string;
  readonly kind: "upload" | "publish" | null;
  readonly operationId: string | null;
  readonly operationStatus: string | null;
  readonly message: string | null;
  readonly createdTime: string | null;
  readonly lastUpdatedTime: string | null;
  readonly checkedAt: string;
}

export interface EdgeClientOptions {
  readonly credentials: EdgeAuthCredentials;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
}

export interface EdgeUploadOptions {
  readonly artifactPath?: string;
  readonly packageBytes?: Uint8Array;
  readonly dryRun?: boolean;
  readonly waitForUpload?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface EdgePublishOptions {
  readonly notes?: string;
  readonly dryRun?: boolean;
  readonly waitForPublish?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface EdgeV1Client {
  readonly upload: (options: EdgeUploadOptions) => Promise<EdgeUploadResult>;
  readonly publish: (options?: EdgePublishOptions) => Promise<EdgePublishResult>;
  readonly fetchStatus: (options?: EdgeFetchStatusOptions) => Promise<EdgeFetchStatusResult>;
}

export class EdgeAdapterError extends Error {
  readonly errorCode: EdgeErrorCode;
  readonly stage: EdgeLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string;
  readonly statusCode: number | null;
  readonly details: Record<string, unknown>;

  constructor(params: {
    readonly message: string;
    readonly errorCode: EdgeErrorCode;
    readonly stage: EdgeLifecycleStage;
    readonly actionRequired: ActionRequired;
    readonly nextStep: string;
    readonly statusCode?: number | null;
    readonly details?: Record<string, unknown>;
    readonly secrets?: readonly string[];
    readonly cause?: unknown;
  }) {
    const secrets = params.secrets ?? [];
    super(scrubKnownSecrets(params.message, secrets));
    this.name = "EdgeAdapterError";
    this.errorCode = params.errorCode;
    this.stage = params.stage;
    this.actionRequired = params.actionRequired;
    this.nextStep = scrubKnownSecrets(params.nextStep, secrets);
    this.statusCode = params.statusCode ?? null;
    const scrubbedDetails = scrubSecrets(params.details ?? {});
    this.details =
      typeof scrubbedDetails === "object" &&
      scrubbedDetails !== null &&
      !Array.isArray(scrubbedDetails)
        ? (scrubbedDetails as Record<string, unknown>)
        : {};
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }
}

export function assertEdgeCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: EdgeStoreConfig,
): EdgeAuthCredentials {
  const resolved = resolveEdgeCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new EdgeAdapterError({
      message: `Edge Add-ons credentials incomplete: missing ${resolved.missingKeys.join(", ")}.`,
      errorCode: "MISSING_CREDENTIALS",
      stage: "config",
      actionRequired: resolved.actionRequired,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    });
  }
  return resolved;
}

export function normalizeEdgeStatus(operationStatus: string | null | undefined): string {
  switch (operationStatus?.trim().toLowerCase()) {
    case "succeeded":
      return "PUBLISHED";
    case "inprogress":
      return "IN_PROGRESS";
    case "failed":
      return "FAILED";
    default:
      return "READY";
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isZipHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

function extractOperationId(locationHeader: string | null): string | null {
  if (locationHeader === null) {
    return null;
  }
  const trimmed = locationHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const withoutTrailingSlash = trimmed.replace(/\/+$/, "");
  const segments = withoutTrailingSlash.split("/");
  const last = segments.at(-1);
  return last !== undefined && last.length > 0 ? last : null;
}

async function safeReadJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { rawBody: text };
  }
}

function extractEdgeErrorMessage(payload: unknown, fallback: string): string {
  const parsed = EdgeErrorPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return fallback;
  }
  const data = parsed.data;
  if (data.message && data.message.trim().length > 0) {
    return data.message.trim();
  }
  if (typeof data.error === "string" && data.error.trim().length > 0) {
    return data.error.trim();
  }
  if (typeof data.error === "object" && data.error !== null && data.error.message) {
    return data.error.message.trim();
  }
  const firstItem = data.errors?.[0];
  if (firstItem?.message && firstItem.message.trim().length > 0) {
    return firstItem.message.trim();
  }
  return fallback;
}

function mapEdgeHttpError(params: {
  readonly status: number;
  readonly payload: unknown;
  readonly stage: EdgeLifecycleStage;
  readonly productId: string;
  readonly secrets: readonly string[];
}): EdgeAdapterError {
  const { status, payload, stage, productId, secrets } = params;
  const apiMessage = extractEdgeErrorMessage(payload, `Edge Add-ons API returned HTTP ${status}.`);

  if (status === 401 || status === 403) {
    return new EdgeAdapterError({
      message: `Edge Add-ons API authentication failed (${status}): ${apiMessage}`,
      errorCode: "AUTH_FAILED",
      stage,
      actionRequired: "human",
      nextStep:
        "Verify EDGE_CLIENT_ID and EDGE_API_KEY in Microsoft Partner Center -> Edge Add-ons -> Publish API.",
      statusCode: status,
      details: { productId, apiMessage: scrubKnownSecrets(apiMessage, secrets) },
      secrets,
    });
  }

  if (status === 404) {
    return new EdgeAdapterError({
      message: `Edge Add-ons product "${productId}" or operation was not found (${status}): ${apiMessage}`,
      errorCode: "MISSING_FIRST_LISTING",
      stage,
      actionRequired: "human",
      nextStep:
        "Create the initial Edge Add-ons product listing in Microsoft Partner Center and verify EDGE_PRODUCT_ID matches the Product ID.",
      statusCode: status,
      details: { productId, apiMessage: scrubKnownSecrets(apiMessage, secrets) },
      secrets,
    });
  }

  if (status === 429) {
    return new EdgeAdapterError({
      message: `Edge Add-ons API rate limit exceeded (${status}): ${apiMessage}`,
      errorCode: "RATE_LIMITED",
      stage,
      actionRequired: "agent",
      nextStep: "Wait briefly and retry the Edge Add-ons API request.",
      statusCode: status,
      details: { productId, apiMessage: scrubKnownSecrets(apiMessage, secrets) },
      secrets,
    });
  }

  if (stage === "publish" && status >= 400 && status < 500) {
    return new EdgeAdapterError({
      message: `Edge Add-ons publish rejected (${status}): ${apiMessage}`,
      errorCode: "PUBLISH_REJECTED",
      stage,
      actionRequired: "human",
      nextStep: "Review the Edge Add-ons draft package and Partner Center listing metadata.",
      statusCode: status,
      details: { productId, apiMessage: scrubKnownSecrets(apiMessage, secrets) },
      secrets,
    });
  }

  return new EdgeAdapterError({
    message: `Edge Add-ons API error (${status}) during ${stage}: ${apiMessage}`,
    errorCode: "EDGE_API_ERROR",
    stage,
    actionRequired: status >= 500 ? "agent" : "human",
    nextStep:
      status >= 500
        ? "Retry the Edge Add-ons API request."
        : "Inspect the Edge Add-ons error details and fix the submission payload or credentials.",
    statusCode: status,
    details: { productId, apiMessage: scrubKnownSecrets(apiMessage, secrets) },
    secrets,
  });
}

function wrapNetworkError(params: {
  readonly error: unknown;
  readonly stage: EdgeLifecycleStage;
  readonly secrets: readonly string[];
}): EdgeAdapterError {
  const { error, stage, secrets } = params;
  if (error instanceof EdgeAdapterError) {
    return error;
  }
  if (error instanceof HttpTimeoutError) {
    return new EdgeAdapterError({
      message: error.message,
      errorCode: "TIMEOUT_ERROR",
      stage,
      actionRequired: "agent",
      nextStep: "Retry the Edge Add-ons API request or increase httpTimeoutMs.",
      secrets,
      cause: error,
    });
  }
  if (error instanceof HttpNetworkError) {
    return new EdgeAdapterError({
      message: error.message,
      errorCode: "NETWORK_ERROR",
      stage,
      actionRequired: "agent",
      nextStep: "Verify network connectivity to api.addons.microsoftedge.microsoft.com and retry.",
      secrets,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new EdgeAdapterError({
    message: `Unexpected Edge Add-ons client error: ${message}`,
    errorCode: "EDGE_API_ERROR",
    stage,
    actionRequired: "agent",
    nextStep: "Inspect the error details and retry.",
    secrets,
    cause: error,
  });
}

export function createEdgeV1Client(options: EdgeClientOptions): EdgeV1Client {
  const baseUrl = (options.apiBaseUrl ?? EDGE_API_BASE_URL).replace(/\/+$/, "");
  const sleep = options.sleep ?? defaultSleep;
  const nowMs = options.nowMs ?? Date.now;
  const { credentials } = options;
  const secrets = [credentials.apiKey, credentials.clientId];

  function authHeaders(): Record<string, string> {
    return {
      Authorization: `ApiKey ${credentials.apiKey}`,
      "X-ClientID": credentials.clientId,
    };
  }

  async function requestOperationStatus(params: {
    readonly kind: "upload" | "publish";
    readonly operationId: string;
    readonly stage: EdgeLifecycleStage;
  }) {
    const { kind, operationId, stage } = params;
    const path =
      kind === "upload"
        ? `/v1/products/${encodeURIComponent(credentials.productId)}/submissions/draft/package/operations/${encodeURIComponent(operationId)}`
        : `/v1/products/${encodeURIComponent(credentials.productId)}/submissions/operations/${encodeURIComponent(operationId)}`;
    const url = `${baseUrl}${path}`;

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "GET",
        headers: authHeaders(),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      });
    } catch (error) {
      throw wrapNetworkError({ error, stage, secrets });
    }

    const payload = await safeReadJson(response);
    if (!response.ok) {
      throw mapEdgeHttpError({
        status: response.status,
        payload,
        stage,
        productId: credentials.productId,
        secrets,
      });
    }

    return EdgeOperationResponseSchema.parse(payload);
  }

  async function upload(uploadOptions: EdgeUploadOptions): Promise<EdgeUploadResult> {
    const dryRun = uploadOptions.dryRun ?? false;
    let packageBytes: Uint8Array;
    const artifactPath = uploadOptions.artifactPath ?? null;

    if (uploadOptions.packageBytes !== undefined) {
      packageBytes = uploadOptions.packageBytes;
    } else if (uploadOptions.artifactPath !== undefined) {
      if (!existsSync(uploadOptions.artifactPath)) {
        throw new EdgeAdapterError({
          message: `Edge package artifact not found at "${uploadOptions.artifactPath}".`,
          errorCode: "ARTIFACT_NOT_FOUND",
          stage: "upload",
          actionRequired: "agent",
          nextStep: "Run the extension build step before uploading to Edge Add-ons.",
          details: { artifactPath: uploadOptions.artifactPath },
          secrets,
        });
      }
      packageBytes = readFileSync(uploadOptions.artifactPath);
    } else {
      throw new EdgeAdapterError({
        message: "Edge upload requires either artifactPath or packageBytes.",
        errorCode: "INVALID_ARTIFACT",
        stage: "upload",
        actionRequired: "agent",
        nextStep: "Provide a valid .zip artifactPath for Edge Add-ons upload.",
        secrets,
      });
    }

    if (!isZipHeader(packageBytes)) {
      throw new EdgeAdapterError({
        message: `Edge artifact${artifactPath ? ` "${artifactPath}"` : ""} is not a valid ZIP archive.`,
        errorCode: "INVALID_ARTIFACT",
        stage: "upload",
        actionRequired: "agent",
        nextStep: "Rebuild the extension .zip package and retry Edge upload.",
        details: { artifactPath },
        secrets,
      });
    }

    const url = `${baseUrl}/v1/products/${encodeURIComponent(credentials.productId)}/submissions/draft/package`;

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        stage: "upload",
        status: "DRY_RUN_OK",
        productId: credentials.productId,
        operationId: null,
        operationStatus: null,
        polledAttempts: 0,
        requestPreview: {
          method: "POST",
          url,
          headers: {
            Authorization: "ApiKey [REDACTED]",
            "X-ClientID": "[REDACTED]",
            "Content-Type": "application/zip",
          },
          artifactPath,
          byteLength: packageBytes.byteLength,
        },
      };
    }

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "Content-Type": "application/zip",
        },
        body: Buffer.from(packageBytes),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      });
    } catch (error) {
      throw wrapNetworkError({ error, stage: "upload", secrets });
    }

    const payload = await safeReadJson(response);
    if (!response.ok) {
      throw mapEdgeHttpError({
        status: response.status,
        payload,
        stage: "upload",
        productId: credentials.productId,
        secrets,
      });
    }

    const operationId = extractOperationId(response.headers.get("location"));
    const waitForUpload = uploadOptions.waitForUpload ?? true;

    if (!waitForUpload || operationId === null) {
      return {
        ok: true,
        dryRun: false,
        stage: "upload",
        status: operationId !== null ? "UPLOAD_IN_PROGRESS" : "UPLOADED",
        productId: credentials.productId,
        operationId,
        operationStatus: operationId !== null ? "InProgress" : "Succeeded",
        polledAttempts: 0,
      };
    }

    const pollIntervalMs = uploadOptions.pollIntervalMs ?? DEFAULT_EDGE_POLL_INTERVAL_MS;
    const maxPollAttempts = uploadOptions.maxPollAttempts ?? DEFAULT_EDGE_MAX_POLL_ATTEMPTS;

    let polledAttempts = 0;
    let lastStatus: string | null = "InProgress";

    for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
      polledAttempts = attempt;
      const op = await requestOperationStatus({
        kind: "upload",
        operationId,
        stage: "upload",
      });
      lastStatus = op.status ?? null;

      if (lastStatus === "Succeeded") {
        return {
          ok: true,
          dryRun: false,
          stage: "upload",
          status: "UPLOADED",
          productId: credentials.productId,
          operationId,
          operationStatus: lastStatus,
          polledAttempts,
        };
      }

      if (lastStatus === "Failed") {
        const failureReason =
          op.message ?? op.errors?.[0]?.message ?? "Edge package processing failed.";
        throw new EdgeAdapterError({
          message: `Edge Add-ons package upload failed: ${failureReason}`,
          errorCode: "UPLOAD_FAILED",
          stage: "upload",
          actionRequired: "agent",
          nextStep: "Inspect the Edge package validation errors, fix the extension, and retry.",
          details: {
            productId: credentials.productId,
            operationId,
            errorCode: op.errorCode ?? null,
            errors: op.errors ?? [],
          },
          secrets,
        });
      }

      if (attempt < maxPollAttempts && pollIntervalMs > 0) {
        await sleep(pollIntervalMs);
      }
    }

    throw new EdgeAdapterError({
      message: `Timed out waiting for Edge Add-ons package upload operation "${operationId}" after ${polledAttempts} attempts.`,
      errorCode: "UPLOAD_TIMEOUT",
      stage: "upload",
      actionRequired: "agent",
      nextStep: "Run `agent-fastlane status --stores edge --json` to check upload completion.",
      details: {
        productId: credentials.productId,
        operationId,
        operationStatus: lastStatus,
        polledAttempts,
      },
      secrets,
    });
  }

  async function publish(publishOptions: EdgePublishOptions = {}): Promise<EdgePublishResult> {
    const dryRun = publishOptions.dryRun ?? false;
    const url = `${baseUrl}/v1/products/${encodeURIComponent(credentials.productId)}/submissions`;
    const body =
      publishOptions.notes !== undefined && publishOptions.notes.trim().length > 0
        ? { notes: publishOptions.notes.trim() }
        : {};

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        stage: "publish",
        status: "DRY_RUN_OK",
        productId: credentials.productId,
        operationId: null,
        operationStatus: null,
        message: null,
        polledAttempts: 0,
        requestPreview: {
          method: "POST",
          url,
          headers: {
            Authorization: "ApiKey [REDACTED]",
            "X-ClientID": "[REDACTED]",
            "Content-Type": "application/json",
          },
          body,
        },
      };
    }

    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      });
    } catch (error) {
      throw wrapNetworkError({ error, stage: "publish", secrets });
    }

    const payload = await safeReadJson(response);
    if (!response.ok) {
      throw mapEdgeHttpError({
        status: response.status,
        payload,
        stage: "publish",
        productId: credentials.productId,
        secrets,
      });
    }

    const operationId = extractOperationId(response.headers.get("location"));
    const waitForPublish = publishOptions.waitForPublish ?? true;

    if (!waitForPublish || operationId === null) {
      return {
        ok: true,
        dryRun: false,
        stage: "publish",
        status: operationId !== null ? "PENDING_REVIEW" : "PUBLISHED",
        productId: credentials.productId,
        operationId,
        operationStatus: operationId !== null ? "InProgress" : "Succeeded",
        message: null,
        polledAttempts: 0,
      };
    }

    const pollIntervalMs = publishOptions.pollIntervalMs ?? DEFAULT_EDGE_POLL_INTERVAL_MS;
    const maxPollAttempts = publishOptions.maxPollAttempts ?? DEFAULT_EDGE_MAX_POLL_ATTEMPTS;

    let polledAttempts = 0;
    let lastStatus: string | null = "InProgress";
    let lastMessage: string | null = null;

    for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
      polledAttempts = attempt;
      const op = await requestOperationStatus({
        kind: "publish",
        operationId,
        stage: "publish",
      });
      lastStatus = op.status ?? null;
      lastMessage = op.message ?? null;

      if (lastStatus === "Succeeded") {
        return {
          ok: true,
          dryRun: false,
          stage: "publish",
          status: "PENDING_REVIEW",
          productId: credentials.productId,
          operationId,
          operationStatus: lastStatus,
          message: lastMessage,
          polledAttempts,
        };
      }

      if (lastStatus === "Failed") {
        const failureReason =
          op.message ?? op.errors?.[0]?.message ?? "Edge submission publish failed.";
        throw new EdgeAdapterError({
          message: `Edge Add-ons submission failed: ${failureReason}`,
          errorCode: "PUBLISH_REJECTED",
          stage: "publish",
          actionRequired: "human",
          nextStep: "Inspect the Edge Add-ons Partner Center submission error and resolve it.",
          details: {
            productId: credentials.productId,
            operationId,
            errorCode: op.errorCode ?? null,
            errors: op.errors ?? [],
          },
          secrets,
        });
      }

      if (attempt < maxPollAttempts && pollIntervalMs > 0) {
        await sleep(pollIntervalMs);
      }
    }

    return {
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "IN_PROGRESS",
      productId: credentials.productId,
      operationId,
      operationStatus: lastStatus,
      message: lastMessage,
      polledAttempts,
    };
  }

  async function fetchStatus(
    statusOptions: EdgeFetchStatusOptions = {},
  ): Promise<EdgeFetchStatusResult> {
    const checkedAt = new Date(nowMs()).toISOString();

    if (statusOptions.operationId === undefined) {
      return {
        ok: true,
        stage: "status",
        status: "READY",
        productId: credentials.productId,
        kind: null,
        operationId: null,
        operationStatus: null,
        message:
          "Edge credentials and productId are configured. Pass an operationId to query a specific upload or submission operation.",
        createdTime: null,
        lastUpdatedTime: null,
        checkedAt,
      };
    }

    const kind = statusOptions.kind ?? "publish";
    const op = await requestOperationStatus({
      kind,
      operationId: statusOptions.operationId,
      stage: "status",
    });

    return {
      ok: true,
      stage: "status",
      status: normalizeEdgeStatus(op.status),
      productId: credentials.productId,
      kind,
      operationId: op.id ?? statusOptions.operationId,
      operationStatus: op.status ?? null,
      message: op.message ?? null,
      createdTime: op.createdTime ?? null,
      lastUpdatedTime: op.lastUpdatedTime ?? null,
      checkedAt,
    };
  }

  return {
    upload,
    publish,
    fetchStatus,
  };
}
