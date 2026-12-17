import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { z } from "zod";
import {
  type ResolvedGithubCredentials,
  resolveGithubCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import type { GithubReleasesStoreConfig } from "../config/schema.js";
import { type ActionRequired, scrubSecrets } from "../envelope.js";
import {
  type FetchLike,
  fetchWithRetry,
  HttpNetworkError,
  HttpTimeoutError,
} from "../http/client.js";
import { scrubKnownSecrets } from "./cws-v2.js";

export const GITHUB_API_BASE_URL = "https://api.github.com";
export const GITHUB_UPLOADS_BASE_URL = "https://uploads.github.com";
export const GITHUB_API_VERSION = "2022-11-28";

export const SUPPORTED_GITHUB_ASSET_EXTENSIONS = new Set([".zip", ".xpi", ".apk", ".ipa"]);

export type GithubLifecycleStage = "config" | "upload" | "publish" | "status";

export type GithubErrorCode =
  | "MISSING_CREDENTIALS"
  | "MISSING_VERSION"
  | "ARTIFACT_NOT_FOUND"
  | "INVALID_ARTIFACT"
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "RELEASE_CONFLICT"
  | "RATE_LIMITED"
  | "ASSET_UPLOAD_FAILED"
  | "GITHUB_API_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT_ERROR";

export const GithubReleaseAssetSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    content_type: z.string().optional(),
    size: z.number().optional(),
    state: z.string().optional(),
    browser_download_url: z.string().optional(),
    url: z.string().optional(),
  })
  .passthrough();

export type GithubReleaseAsset = z.infer<typeof GithubReleaseAssetSchema>;

export const GithubReleaseSchema = z
  .object({
    id: z.number(),
    tag_name: z.string(),
    name: z.string().nullable().optional(),
    body: z.string().nullable().optional(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    html_url: z.string(),
    upload_url: z.string().optional(),
    target_commitish: z.string().optional(),
    created_at: z.string().optional(),
    published_at: z.string().nullable().optional(),
    assets: z.array(GithubReleaseAssetSchema).default([]),
  })
  .passthrough();

export type GithubRelease = z.infer<typeof GithubReleaseSchema>;

export type GithubNormalizedStatus = "PUBLISHED" | "DRAFT" | "PRERELEASE" | "NOT_FOUND";

export interface GithubAdapterErrorOptions {
  readonly code: GithubErrorCode;
  readonly stage: GithubLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string;
  readonly httpStatus?: number;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class GithubAdapterError extends Error {
  readonly code: GithubErrorCode;
  readonly stage: GithubLifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string;
  readonly httpStatus: number | undefined;
  readonly details: Record<string, unknown>;

  constructor(message: string, options: GithubAdapterErrorOptions) {
    super(scrubKnownSecrets(message));
    this.name = "GithubAdapterError";
    this.code = options.code;
    this.stage = options.stage;
    this.actionRequired = options.actionRequired;
    this.nextStep = scrubKnownSecrets(options.nextStep);
    this.httpStatus = options.httpStatus;
    const rawDetails = options.details ?? {};
    const scrubbed = scrubSecrets(rawDetails);
    this.details =
      typeof scrubbed === "object" && scrubbed !== null && !Array.isArray(scrubbed)
        ? (scrubbed as Record<string, unknown>)
        : {};
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface GithubClientOptions {
  readonly credentials: Extract<ResolvedGithubCredentials, { readonly ok: true }>;
  readonly apiBaseUrl?: string;
  readonly uploadsBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export interface GithubCreateOrUpdateReleaseInput {
  readonly tagName: string;
  readonly name?: string;
  readonly body?: string;
  readonly targetCommitish?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly generateReleaseNotes?: boolean;
}

export interface GithubUploadAssetOptions {
  readonly releaseId: number;
  readonly artifactPath: string;
  readonly assetName?: string;
}

export interface GithubDeployOptions {
  readonly tagName: string;
  readonly releaseName?: string;
  readonly body?: string;
  readonly targetCommitish?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly generateReleaseNotes?: boolean;
  readonly overwriteAssets?: boolean;
  readonly artifactPaths: readonly string[];
}

export interface GithubDeployResult {
  readonly ok: true;
  readonly owner: string;
  readonly repo: string;
  readonly releaseId: number;
  readonly tagName: string;
  readonly releaseName: string | null;
  readonly htmlUrl: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly created: boolean;
  readonly status: GithubNormalizedStatus;
  readonly assets: readonly {
    readonly id: number;
    readonly name: string;
    readonly size: number | undefined;
    readonly contentType: string;
    readonly downloadUrl: string | undefined;
  }[];
  readonly uploadedAt: string;
}

export interface GithubFetchStatusOptions {
  readonly tagName?: string;
}

export interface GithubFetchStatusResult {
  readonly ok: true;
  readonly owner: string;
  readonly repo: string;
  readonly status: GithubNormalizedStatus;
  readonly releaseId: number | null;
  readonly tagName: string | null;
  readonly releaseName: string | null;
  readonly htmlUrl: string | null;
  readonly draft: boolean | null;
  readonly prerelease: boolean | null;
  readonly publishedAt: string | null;
  readonly assets: readonly {
    readonly id: number;
    readonly name: string;
    readonly size: number | undefined;
    readonly downloadUrl: string | undefined;
  }[];
  readonly checkedAt: string;
}

export interface GithubRequestPreview {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Record<string, unknown>;
}

export function assertGithubCredentialsReady(
  env: ValidatedEnv,
  storeConfig?: GithubReleasesStoreConfig,
): Extract<ResolvedGithubCredentials, { readonly ok: true }> {
  const resolved = resolveGithubCredentials(env, storeConfig);
  if (!resolved.ok) {
    throw new GithubAdapterError(
      `Missing GitHub Releases credentials: ${resolved.missingKeys.join(", ")}.`,
      {
        code: "MISSING_CREDENTIALS",
        stage: "config",
        actionRequired: resolved.actionRequired,
        nextStep: resolved.nextStep,
        details: {
          missingKeys: resolved.missingKeys,
        },
      },
    );
  }
  return resolved;
}

export function resolveGithubTagName(pattern: string, version: string | undefined): string {
  if (pattern.includes("${version}")) {
    if (version === undefined || version.trim().length === 0) {
      throw new GithubAdapterError(
        `Cannot expand GitHub tagPattern "${pattern}" without a version.`,
        {
          code: "MISSING_VERSION",
          stage: "config",
          actionRequired: "agent",
          nextStep:
            "Pass `--version-name <version>` or ensure package.json / manifest.json declares a version.",
          details: { tagPattern: pattern },
        },
      );
    }
    return pattern.replaceAll("${version}", version.trim());
  }
  return pattern;
}

export function getGithubAssetContentType(artifactPath: string): string {
  const ext = extname(artifactPath).toLowerCase();
  switch (ext) {
    case ".zip":
      return "application/zip";
    case ".xpi":
      return "application/x-xpinstall";
    case ".apk":
      return "application/vnd.android.package-archive";
    default:
      return "application/octet-stream";
  }
}

export function normalizeGithubStatus(release: GithubRelease | null): GithubNormalizedStatus {
  if (release === null) {
    return "NOT_FOUND";
  }
  if (release.draft) {
    return "DRAFT";
  }
  if (release.prerelease) {
    return "PRERELEASE";
  }
  return "PUBLISHED";
}

function validateArtifactFile(
  artifactPath: string,
  stage: GithubLifecycleStage,
): { readonly size: number; readonly content: Buffer; readonly contentType: string } {
  if (!existsSync(artifactPath)) {
    throw new GithubAdapterError(`GitHub release artifact not found at ${artifactPath}.`, {
      code: "ARTIFACT_NOT_FOUND",
      stage,
      actionRequired: "agent",
      nextStep: `Build the package or fix stores.github.artifactPath (${artifactPath}).`,
      details: { artifactPath },
    });
  }

  const stats = statSync(artifactPath);
  if (!stats.isFile() || stats.size === 0) {
    throw new GithubAdapterError(
      `GitHub release artifact at ${artifactPath} must be a non-empty file.`,
      {
        code: "INVALID_ARTIFACT",
        stage,
        actionRequired: "agent",
        nextStep: `Rebuild a valid package at ${artifactPath}.`,
        details: { artifactPath, size: stats.size },
      },
    );
  }

  const ext = extname(artifactPath).toLowerCase();
  if (!SUPPORTED_GITHUB_ASSET_EXTENSIONS.has(ext)) {
    throw new GithubAdapterError(
      `Unsupported GitHub release asset extension "${ext || "(none)"}" at ${artifactPath}. Expected one of: .zip, .xpi, .apk, .ipa.`,
      {
        code: "INVALID_ARTIFACT",
        stage,
        actionRequired: "agent",
        nextStep:
          "Configure stores.github.artifactPath to point to a .zip, .xpi, .apk, or .ipa file.",
        details: { artifactPath, extension: ext },
      },
    );
  }

  const content = readFileSync(artifactPath);
  return {
    size: stats.size,
    content,
    contentType: getGithubAssetContentType(artifactPath),
  };
}

function parseErrorMessageFromBody(rawText: string): string {
  if (rawText.trim().length === 0) {
    return "Empty response body";
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.message === "string" && record.message.trim().length > 0) {
        return scrubKnownSecrets(record.message);
      }
    }
  } catch {
    // Fallback to raw text
  }
  return scrubKnownSecrets(rawText.slice(0, 300));
}

function mapGithubHttpError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly stage: GithubLifecycleStage;
  readonly owner: string;
  readonly repo: string;
  readonly url: string;
}): GithubAdapterError {
  const apiMessage = parseErrorMessageFromBody(params.rawBody);
  const details: Record<string, unknown> = {
    httpStatus: params.status,
    owner: params.owner,
    repo: params.repo,
    url: scrubKnownSecrets(params.url),
    apiMessage,
  };

  if (params.status === 401 || params.status === 403) {
    const isRateLimit = params.status === 403 && /rate limit/i.test(apiMessage);
    if (isRateLimit) {
      return new GithubAdapterError(`GitHub API rate limit exceeded: ${apiMessage}`, {
        code: "RATE_LIMITED",
        stage: params.stage,
        actionRequired: "agent",
        httpStatus: params.status,
        nextStep: "Wait for the GitHub API rate limit reset or use a token with higher quota.",
        details,
      });
    }
    return new GithubAdapterError(`GitHub authentication/authorization failed: ${apiMessage}`, {
      code: "AUTH_FAILED",
      stage: params.stage,
      actionRequired: "human",
      httpStatus: params.status,
      nextStep:
        "Verify GITHUB_TOKEN is valid and has `contents: write` (or `repo`) permission on the target repository.",
      details,
    });
  }

  if (params.status === 404) {
    return new GithubAdapterError(
      `GitHub repository or release not found (${params.owner}/${params.repo}): ${apiMessage}`,
      {
        code: "NOT_FOUND",
        stage: params.stage,
        actionRequired: "agent",
        httpStatus: params.status,
        nextStep: `Verify owner/repo (${params.owner}/${params.repo}) and GITHUB_TOKEN repository access.`,
        details,
      },
    );
  }

  if (params.status === 422) {
    return new GithubAdapterError(`GitHub Release validation/conflict error: ${apiMessage}`, {
      code: "RELEASE_CONFLICT",
      stage: params.stage,
      actionRequired: "agent",
      httpStatus: params.status,
      nextStep: "Check tagName, targetCommitish, or duplicate asset names in stores.github.",
      details,
    });
  }

  if (params.status === 429) {
    return new GithubAdapterError(`GitHub API rate limit exceeded: ${apiMessage}`, {
      code: "RATE_LIMITED",
      stage: params.stage,
      actionRequired: "agent",
      httpStatus: params.status,
      nextStep: "Retry after the GitHub rate-limit window resets.",
      details,
    });
  }

  return new GithubAdapterError(`GitHub API error (${params.status}): ${apiMessage}`, {
    code: "GITHUB_API_ERROR",
    stage: params.stage,
    actionRequired: "agent",
    httpStatus: params.status,
    nextStep: "Inspect details.apiMessage and retry.",
    details,
  });
}

export interface GithubReleasesClient {
  getReleaseByTag(tagName: string): Promise<GithubRelease | null>;
  getLatestRelease(): Promise<GithubRelease | null>;
  listReleases(perPage?: number): Promise<readonly GithubRelease[]>;
  createRelease(input: GithubCreateOrUpdateReleaseInput): Promise<GithubRelease>;
  updateRelease(
    releaseId: number,
    input: Partial<GithubCreateOrUpdateReleaseInput>,
  ): Promise<GithubRelease>;
  deleteReleaseAsset(assetId: number): Promise<void>;
  uploadReleaseAsset(options: GithubUploadAssetOptions): Promise<GithubReleaseAsset>;
  deployRelease(options: GithubDeployOptions): Promise<GithubDeployResult>;
  fetchStatus(options?: GithubFetchStatusOptions): Promise<GithubFetchStatusResult>;
  previewDeploy(options: GithubDeployOptions): readonly GithubRequestPreview[];
}

export function createGithubReleasesClient(options: GithubClientOptions): GithubReleasesClient {
  const apiBaseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, "");
  const uploadsBaseUrl = (options.uploadsBaseUrl ?? GITHUB_UPLOADS_BASE_URL).replace(/\/+$/, "");
  const { owner, repo, token } = options.credentials;

  const baseHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "agent-fastlane",
  });

  async function executeRequest(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PATCH" | "DELETE";
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: RequestInit["body"];
      readonly stage: GithubLifecycleStage;
      readonly allowNotFound?: boolean;
    },
  ): Promise<{ readonly status: number; readonly text: string } | null> {
    let response: Response;
    try {
      response = await fetchWithRetry(url, {
        method: init.method,
        headers: {
          ...baseHeaders(),
          ...(init.headers ?? {}),
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
        ...(options.random !== undefined ? { random: options.random } : {}),
      });
    } catch (error) {
      if (error instanceof HttpTimeoutError) {
        throw new GithubAdapterError(error.message, {
          code: "TIMEOUT_ERROR",
          stage: init.stage,
          actionRequired: "agent",
          nextStep: "Retry the GitHub Releases request or check network connectivity.",
          details: { url: scrubKnownSecrets(url), timeoutMs: error.timeoutMs },
          cause: error,
        });
      }
      if (error instanceof HttpNetworkError) {
        throw new GithubAdapterError(error.message, {
          code: "NETWORK_ERROR",
          stage: init.stage,
          actionRequired: "agent",
          nextStep: "Verify outbound connectivity to api.github.com and uploads.github.com.",
          details: { url: scrubKnownSecrets(url) },
          cause: error,
        });
      }
      throw new GithubAdapterError(
        `Unexpected error calling GitHub Releases API: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: "NETWORK_ERROR",
          stage: init.stage,
          actionRequired: "agent",
          nextStep: "Inspect details and retry.",
          details: { url: scrubKnownSecrets(url) },
          cause: error,
        },
      );
    }

    const rawText = await response.text();
    if (init.allowNotFound && response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw mapGithubHttpError({
        status: response.status,
        rawBody: rawText,
        stage: init.stage,
        owner,
        repo,
        url,
      });
    }

    return { status: response.status, text: rawText };
  }

  async function getReleaseByTag(tagName: string): Promise<GithubRelease | null> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tagName)}`;
    const res = await executeRequest(url, {
      method: "GET",
      stage: "status",
      allowNotFound: true,
    });
    if (res === null) {
      return null;
    }
    return GithubReleaseSchema.parse(JSON.parse(res.text));
  }

  async function getLatestRelease(): Promise<GithubRelease | null> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    const res = await executeRequest(url, {
      method: "GET",
      stage: "status",
      allowNotFound: true,
    });
    if (res === null) {
      return null;
    }
    return GithubReleaseSchema.parse(JSON.parse(res.text));
  }

  async function listReleases(perPage = 5): Promise<readonly GithubRelease[]> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${perPage}`;
    const res = await executeRequest(url, {
      method: "GET",
      stage: "status",
    });
    if (res === null) {
      return [];
    }
    return z.array(GithubReleaseSchema).parse(JSON.parse(res.text));
  }

  async function createRelease(input: GithubCreateOrUpdateReleaseInput): Promise<GithubRelease> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`;
    const payload: Record<string, unknown> = {
      tag_name: input.tagName,
      draft: input.draft ?? false,
      prerelease: input.prerelease ?? false,
      generate_release_notes: input.generateReleaseNotes ?? false,
    };
    if (input.name !== undefined) {
      payload.name = input.name;
    }
    if (input.body !== undefined) {
      payload.body = input.body;
    }
    if (input.targetCommitish !== undefined) {
      payload.target_commitish = input.targetCommitish;
    }

    const res = await executeRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      stage: "publish",
    });
    if (res === null) {
      throw new GithubAdapterError("Empty response when creating GitHub release.", {
        code: "GITHUB_API_ERROR",
        stage: "publish",
        actionRequired: "agent",
        nextStep: "Retry release creation.",
      });
    }
    return GithubReleaseSchema.parse(JSON.parse(res.text));
  }

  async function updateRelease(
    releaseId: number,
    input: Partial<GithubCreateOrUpdateReleaseInput>,
  ): Promise<GithubRelease> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}`;
    const payload: Record<string, unknown> = {};
    if (input.tagName !== undefined) {
      payload.tag_name = input.tagName;
    }
    if (input.name !== undefined) {
      payload.name = input.name;
    }
    if (input.body !== undefined) {
      payload.body = input.body;
    }
    if (input.targetCommitish !== undefined) {
      payload.target_commitish = input.targetCommitish;
    }
    if (input.draft !== undefined) {
      payload.draft = input.draft;
    }
    if (input.prerelease !== undefined) {
      payload.prerelease = input.prerelease;
    }

    const res = await executeRequest(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      stage: "publish",
    });
    if (res === null) {
      throw new GithubAdapterError("Empty response when updating GitHub release.", {
        code: "GITHUB_API_ERROR",
        stage: "publish",
        actionRequired: "agent",
        nextStep: "Retry release update.",
      });
    }
    return GithubReleaseSchema.parse(JSON.parse(res.text));
  }

  async function deleteReleaseAsset(assetId: number): Promise<void> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${assetId}`;
    await executeRequest(url, {
      method: "DELETE",
      stage: "upload",
      allowNotFound: true,
    });
  }

  async function uploadReleaseAsset(
    uploadOptions: GithubUploadAssetOptions,
  ): Promise<GithubReleaseAsset> {
    const fileData = validateArtifactFile(uploadOptions.artifactPath, "upload");
    const assetName = uploadOptions.assetName ?? basename(uploadOptions.artifactPath);
    const url = `${uploadsBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${uploadOptions.releaseId}/assets?name=${encodeURIComponent(assetName)}`;

    const res = await executeRequest(url, {
      method: "POST",
      headers: {
        "Content-Type": fileData.contentType,
        "Content-Length": String(fileData.size),
      },
      body: new Uint8Array(fileData.content),
      stage: "upload",
    });
    if (res === null) {
      throw new GithubAdapterError(`Failed to upload release asset ${assetName}.`, {
        code: "ASSET_UPLOAD_FAILED",
        stage: "upload",
        actionRequired: "agent",
        nextStep: "Retry asset upload.",
      });
    }
    return GithubReleaseAssetSchema.parse(JSON.parse(res.text));
  }

  async function deployRelease(deployOptions: GithubDeployOptions): Promise<GithubDeployResult> {
    // Validate all artifacts upfront before mutating GitHub state
    for (const artifactPath of deployOptions.artifactPaths) {
      validateArtifactFile(artifactPath, "upload");
    }

    const existing = await getReleaseByTag(deployOptions.tagName);
    let release: GithubRelease;
    let created = false;

    if (existing === null) {
      release = await createRelease({
        tagName: deployOptions.tagName,
        ...(deployOptions.releaseName !== undefined ? { name: deployOptions.releaseName } : {}),
        ...(deployOptions.body !== undefined ? { body: deployOptions.body } : {}),
        ...(deployOptions.targetCommitish !== undefined
          ? { targetCommitish: deployOptions.targetCommitish }
          : {}),
        draft: deployOptions.draft ?? false,
        prerelease: deployOptions.prerelease ?? false,
        generateReleaseNotes: deployOptions.generateReleaseNotes ?? false,
      });
      created = true;
    } else {
      release = await updateRelease(existing.id, {
        ...(deployOptions.releaseName !== undefined ? { name: deployOptions.releaseName } : {}),
        ...(deployOptions.body !== undefined ? { body: deployOptions.body } : {}),
        ...(deployOptions.targetCommitish !== undefined
          ? { targetCommitish: deployOptions.targetCommitish }
          : {}),
        ...(deployOptions.draft !== undefined ? { draft: deployOptions.draft } : {}),
        ...(deployOptions.prerelease !== undefined ? { prerelease: deployOptions.prerelease } : {}),
      });
    }

    const overwriteAssets = deployOptions.overwriteAssets ?? true;
    const uploadedAssets: Array<{
      readonly id: number;
      readonly name: string;
      readonly size: number | undefined;
      readonly contentType: string;
      readonly downloadUrl: string | undefined;
    }> = [];

    for (const artifactPath of deployOptions.artifactPaths) {
      const assetName = basename(artifactPath);
      if (overwriteAssets) {
        const colliding = release.assets.find((asset) => asset.name === assetName);
        if (colliding !== undefined) {
          await deleteReleaseAsset(colliding.id);
        }
      }

      const uploaded = await uploadReleaseAsset({
        releaseId: release.id,
        artifactPath,
        assetName,
      });
      uploadedAssets.push({
        id: uploaded.id,
        name: uploaded.name,
        size: uploaded.size,
        contentType: uploaded.content_type ?? getGithubAssetContentType(artifactPath),
        downloadUrl: uploaded.browser_download_url,
      });
    }

    return {
      ok: true,
      owner,
      repo,
      releaseId: release.id,
      tagName: release.tag_name,
      releaseName: release.name ?? null,
      htmlUrl: release.html_url,
      draft: release.draft,
      prerelease: release.prerelease,
      created,
      status: normalizeGithubStatus(release),
      assets: uploadedAssets,
      uploadedAt: new Date().toISOString(),
    };
  }

  async function fetchStatus(
    statusOptions: GithubFetchStatusOptions = {},
  ): Promise<GithubFetchStatusResult> {
    let release: GithubRelease | null = null;
    if (statusOptions.tagName !== undefined) {
      release = await getReleaseByTag(statusOptions.tagName);
    } else {
      release = await getLatestRelease();
      if (release === null) {
        const recent = await listReleases(1);
        release = recent[0] ?? null;
      }
    }

    return {
      ok: true,
      owner,
      repo,
      status: normalizeGithubStatus(release),
      releaseId: release?.id ?? null,
      tagName: release?.tag_name ?? statusOptions.tagName ?? null,
      releaseName: release?.name ?? null,
      htmlUrl: release?.html_url ?? null,
      draft: release?.draft ?? null,
      prerelease: release?.prerelease ?? null,
      publishedAt: release?.published_at ?? null,
      assets: (release?.assets ?? []).map((asset) => ({
        id: asset.id,
        name: asset.name,
        size: asset.size,
        downloadUrl: asset.browser_download_url,
      })),
      checkedAt: new Date().toISOString(),
    };
  }

  function previewDeploy(deployOptions: GithubDeployOptions): readonly GithubRequestPreview[] {
    const releaseUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`;
    const previews: GithubRequestPreview[] = [
      {
        method: "POST",
        url: releaseUrl,
        headers: {
          Authorization: "Bearer [REDACTED]",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "Content-Type": "application/json",
        },
        body: {
          tag_name: deployOptions.tagName,
          ...(deployOptions.releaseName !== undefined ? { name: deployOptions.releaseName } : {}),
          ...(deployOptions.body !== undefined ? { body: deployOptions.body } : {}),
          draft: deployOptions.draft ?? false,
          prerelease: deployOptions.prerelease ?? false,
          generate_release_notes: deployOptions.generateReleaseNotes ?? false,
        },
      },
    ];

    for (const artifactPath of deployOptions.artifactPaths) {
      const assetName = basename(artifactPath);
      previews.push({
        method: "POST",
        url: `${uploadsBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/{releaseId}/assets?name=${encodeURIComponent(assetName)}`,
        headers: {
          Authorization: "Bearer [REDACTED]",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "Content-Type": getGithubAssetContentType(artifactPath),
        },
      });
    }

    return previews;
  }

  return {
    getReleaseByTag,
    getLatestRelease,
    listReleases,
    createRelease,
    updateRelease,
    deleteReleaseAsset,
    uploadReleaseAsset,
    deployRelease,
    fetchStatus,
    previewDeploy,
  };
}
