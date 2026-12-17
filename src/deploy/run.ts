import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AmoAdapterError,
  type AmoUploadResult,
  type AmoVersionResult,
  AscAdapterError,
  type AscMetadataSyncResult,
  type AscPublishResult,
  type AscUploadResult,
  CwsAdapterError,
  type CwsPublishResult,
  type CwsUploadResult,
  createAmoV5Client,
  createAscV1Client,
  createCwsV2Client,
  createEdgeV1Client,
  createGithubReleasesClient,
  createPlayV3Client,
  EdgeAdapterError,
  type EdgePublishResult,
  type EdgeUploadResult,
  GithubAdapterError,
  type GithubDeployResult,
  PlayAdapterError,
  type PlayMetadataSyncResult,
  type PlayPublishResult,
  type PlayUploadResult,
  resolveGithubTagName,
} from "../adapters/index.js";
import { buildChromeBrowserFallback, resolveArtifactPath } from "../config/browser-fallback.js";
import {
  loadValidatedEnv,
  resolveAppleCredentials,
  resolveChromeCredentials,
  resolveEdgeCredentials,
  resolveFirefoxCredentials,
  resolveGithubCredentials,
  resolvePlayCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import { loadConfig } from "../config/load.js";
import type {
  AppleDistribution,
  AppleStoreConfig,
  ChromeStoreConfig,
  EdgeStoreConfig,
  FirefoxChannel,
  FirefoxStoreConfig,
  GithubReleasesStoreConfig,
  PlayStoreConfig,
} from "../config/schema.js";
import {
  type ActionRequired,
  type CliEnvelope,
  createEnvelope,
  type LifecycleStage,
  type StoreScope,
  scrubString,
} from "../envelope.js";
import type { FetchLike } from "../http/client.js";
import type { CommandRunner } from "../preflight/gates.js";
import { collectConfiguredGithubArtifactPaths } from "../preflight/github.js";
import { resolveTargetStores, type TargetStore } from "../preflight/manifest.js";
import {
  type AppleLocaleMetadata,
  auditMetadata,
  type PlayLocaleMetadata,
} from "../preflight/metadata.js";
import { runPreflight } from "../preflight/run.js";

export interface RunDeployOptions {
  readonly cwd: string;
  readonly store: StoreScope;
  readonly dryRun: boolean;
  readonly publish: boolean;
  readonly syncMetadata?: boolean;
  readonly configPath?: string;
  readonly dotenvPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly releaseNotes?: string;
  readonly approvalNotes?: string;
  readonly channel?: FirefoxChannel;
  readonly deployPercentage?: number;
  readonly track?: string;
  readonly distribution?: AppleDistribution;
  readonly versionName?: string;
  readonly buildNumber?: string;
  readonly tag?: string;
  readonly commandRunner?: CommandRunner;
  readonly gateTimeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly httpTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly cwsApiBaseUrl?: string;
  readonly cwsOauthTokenUrl?: string;
  readonly edgeApiBaseUrl?: string;
  readonly amoApiBaseUrl?: string;
  readonly playApiBaseUrl?: string;
  readonly playOauthTokenUrl?: string;
  readonly ascApiBaseUrl?: string;
  readonly githubApiBaseUrl?: string;
  readonly githubUploadsBaseUrl?: string;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface StoreDeploySuccess {
  readonly ok: true;
  readonly store: TargetStore;
  readonly stage: "upload" | "publish";
  readonly status: string;
  readonly upload:
    | CwsUploadResult
    | EdgeUploadResult
    | AmoUploadResult
    | PlayUploadResult
    | AscUploadResult
    | GithubDeployResult;
  readonly metadata?: PlayMetadataSyncResult | AscMetadataSyncResult;
  readonly publish?:
    | CwsPublishResult
    | EdgePublishResult
    | AmoVersionResult
    | PlayPublishResult
    | AscPublishResult
    | GithubDeployResult;
}

export interface StoreDeployFailure {
  readonly ok: false;
  readonly store: TargetStore;
  readonly stage: LifecycleStage;
  readonly status: "FAILED";
  readonly actionRequired: ActionRequired;
  readonly errorCode: string;
  readonly nextStep: string;
  readonly statusCode?: number | null;
  readonly details: Record<string, unknown>;
}

export type StoreDeployOutcome = StoreDeploySuccess | StoreDeployFailure;

function buildDeployFailureEnvelope(params: {
  readonly store: StoreScope;
  readonly stage: LifecycleStage;
  readonly status?: string;
  readonly actionRequired: ActionRequired;
  readonly errorCode: string;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;
}): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "deploy",
    store: params.store,
    stage: params.stage,
    status: params.status ?? "FAILED",
    actionRequired: params.actionRequired,
    errorCode: params.errorCode,
    nextStep: params.nextStep,
    details: params.details,
  });
}

function validateDeployPercentage(value: number | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    return "Invalid --deploy-percentage value. Expected a number between 1 and 100.";
  }
  return null;
}

async function deployChromeStore(params: {
  readonly cwd: string;
  readonly storeConfig: ChromeStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
}): Promise<StoreDeployOutcome> {
  const resolved = resolveChromeCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "chrome",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  try {
    const client = createCwsV2Client({
      credentials: resolved,
      ...(params.options.cwsApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.cwsApiBaseUrl }
        : {}),
      ...(params.options.cwsOauthTokenUrl !== undefined
        ? { oauthTokenUrl: params.options.cwsOauthTokenUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
      ...(params.options.nowMs !== undefined ? { nowMs: params.options.nowMs } : {}),
    });

    const resolvedArtifact = resolveArtifactPath(
      params.cwd,
      params.storeConfig.artifactPath,
      "chrome",
    );
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "chrome",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: params.storeConfig.artifactPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }

    const uploadResult = await client.uploadPackage({
      artifactPath: resolvedArtifact.path,
      dryRun: params.options.dryRun,
      ...(params.options.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.options.pollIntervalMs }
        : {}),
      ...(params.options.maxPollAttempts !== undefined
        ? { maxPollAttempts: params.options.maxPollAttempts }
        : {}),
    });

    if (!params.options.publish) {
      return {
        ok: true,
        store: "chrome",
        stage: "upload",
        status: uploadResult.status,
        upload: uploadResult,
      };
    }

    const deployPercentage = params.options.deployPercentage;
    const publishType =
      deployPercentage !== undefined && deployPercentage < 100
        ? "STAGED_PUBLISH"
        : "DEFAULT_PUBLISH";

    const publishResult = await client.publishItem({
      publishTarget: params.storeConfig.publishTarget,
      publishType,
      ...(deployPercentage !== undefined ? { deployPercentage } : {}),
      dryRun: params.options.dryRun,
    });

    return {
      ok: true,
      store: "chrome",
      stage: "publish",
      status: publishResult.status,
      upload: uploadResult,
      publish: publishResult,
    };
  } catch (error) {
    if (error instanceof CwsAdapterError) {
      return {
        ok: false,
        store: "chrome",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.code,
        nextStep: error.nextStep,
        statusCode: error.statusCode,
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "Chrome Web Store deployment failed.";
    return {
      ok: false,
      store: "chrome",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CWS_DEPLOY_ERROR",
      nextStep: "Inspect Chrome Web Store configuration and retry.",
      details: { message },
    };
  }
}

async function deployEdgeStore(params: {
  readonly cwd: string;
  readonly storeConfig: EdgeStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
}): Promise<StoreDeployOutcome> {
  const resolved = resolveEdgeCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "edge",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  try {
    const client = createEdgeV1Client({
      credentials: resolved,
      ...(params.options.edgeApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.edgeApiBaseUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
      ...(params.options.nowMs !== undefined ? { nowMs: params.options.nowMs } : {}),
    });

    const resolvedArtifact = resolveArtifactPath(
      params.cwd,
      params.storeConfig.artifactPath,
      "edge",
    );
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "edge",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: params.storeConfig.artifactPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }

    const uploadResult = await client.upload({
      artifactPath: resolvedArtifact.path,
      dryRun: params.options.dryRun,
      ...(params.options.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.options.pollIntervalMs }
        : {}),
      ...(params.options.maxPollAttempts !== undefined
        ? { maxPollAttempts: params.options.maxPollAttempts }
        : {}),
    });

    if (!params.options.publish) {
      return {
        ok: true,
        store: "edge",
        stage: "upload",
        status: uploadResult.status,
        upload: uploadResult,
      };
    }

    const notes =
      params.options.approvalNotes ?? params.options.releaseNotes ?? params.storeConfig.notes;
    const publishResult = await client.publish({
      ...(notes !== undefined ? { notes } : {}),
      dryRun: params.options.dryRun,
      ...(params.options.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.options.pollIntervalMs }
        : {}),
      ...(params.options.maxPollAttempts !== undefined
        ? { maxPollAttempts: params.options.maxPollAttempts }
        : {}),
    });

    return {
      ok: true,
      store: "edge",
      stage: "publish",
      status: publishResult.status,
      upload: uploadResult,
      publish: publishResult,
    };
  } catch (error) {
    if (error instanceof EdgeAdapterError) {
      return {
        ok: false,
        store: "edge",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.errorCode,
        nextStep: error.nextStep,
        statusCode: error.statusCode,
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "Edge Add-ons deployment failed.";
    return {
      ok: false,
      store: "edge",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "EDGE_DEPLOY_ERROR",
      nextStep: "Inspect Edge Add-ons configuration and retry.",
      details: { message },
    };
  }
}

async function deployFirefoxStore(params: {
  readonly cwd: string;
  readonly storeConfig: FirefoxStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
}): Promise<StoreDeployOutcome> {
  const resolved = resolveFirefoxCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "firefox",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  try {
    const client = createAmoV5Client({
      credentials: resolved,
      ...(params.options.amoApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.amoApiBaseUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
      ...(params.options.nowMs !== undefined ? { nowMs: params.options.nowMs } : {}),
    });

    const resolvedArtifact = resolveArtifactPath(
      params.cwd,
      params.storeConfig.artifactPath,
      "firefox",
    );
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "firefox",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: params.storeConfig.artifactPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }

    const channel: FirefoxChannel = params.options.channel ?? params.storeConfig.channel;
    const uploadResult = await client.uploadPackage({
      artifactPath: resolvedArtifact.path,
      channel,
      dryRun: params.options.dryRun,
      ...(params.options.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.options.pollIntervalMs }
        : {}),
      ...(params.options.maxPollAttempts !== undefined
        ? { maxPollAttempts: params.options.maxPollAttempts }
        : {}),
    });

    if (!params.options.publish) {
      return {
        ok: true,
        store: "firefox",
        stage: "upload",
        status: uploadResult.status,
        upload: uploadResult,
      };
    }

    const uploadUuid = uploadResult.uuid ?? "dry-run-upload-uuid";
    const sourceArchivePath =
      params.storeConfig.sourceArchivePath !== undefined
        ? resolve(params.cwd, params.storeConfig.sourceArchivePath)
        : undefined;

    const sharedVersionOptions = {
      uploadUuid,
      channel,
      requiresSourceArchive: params.storeConfig.requiresSourceArchive,
      ...(sourceArchivePath !== undefined ? { sourceArchivePath } : {}),
      ...(params.options.releaseNotes !== undefined
        ? { releaseNotes: params.options.releaseNotes }
        : {}),
      ...(params.options.approvalNotes !== undefined
        ? { approvalNotes: params.options.approvalNotes }
        : {}),
      dryRun: params.options.dryRun,
    };

    const versionResult =
      resolved.addonId !== undefined
        ? await client.createVersion({
            ...sharedVersionOptions,
            addonId: resolved.addonId,
          })
        : await client.createAddon(sharedVersionOptions);

    return {
      ok: true,
      store: "firefox",
      stage: "publish",
      status: versionResult.status,
      upload: uploadResult,
      publish: versionResult,
    };
  } catch (error) {
    if (error instanceof AmoAdapterError) {
      return {
        ok: false,
        store: "firefox",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.code,
        nextStep: error.nextStep,
        statusCode: error.statusCode,
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "Firefox AMO deployment failed.";
    return {
      ok: false,
      store: "firefox",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "AMO_DEPLOY_ERROR",
      nextStep: "Inspect Firefox AMO configuration and retry.",
      details: { message },
    };
  }
}

async function deployPlayStore(params: {
  readonly cwd: string;
  readonly storeConfig: PlayStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
  readonly playLocales?: readonly PlayLocaleMetadata[];
}): Promise<StoreDeployOutcome> {
  const resolved = resolvePlayCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "play",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  try {
    const client = createPlayV3Client({
      credentials: resolved,
      defaultLocale: params.storeConfig.defaultLocale,
      ...(params.options.playApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.playApiBaseUrl }
        : {}),
      ...(params.options.playOauthTokenUrl !== undefined
        ? { oauthTokenUrl: params.options.playOauthTokenUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
      ...(params.options.nowMs !== undefined ? { nowMs: params.options.nowMs } : {}),
    });

    const resolvedArtifact = resolveArtifactPath(
      params.cwd,
      params.storeConfig.artifactPath,
      "play",
    );
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "play",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: params.storeConfig.artifactPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }

    const hasMetadata = params.playLocales !== undefined && params.playLocales.length > 0;
    const track = params.options.track ?? params.storeConfig.track;
    const uploadResult = await client.uploadPackage({
      artifactPath: resolvedArtifact.path,
      artifactType: params.storeConfig.artifactType,
      track,
      commitDraft: !params.options.publish && !hasMetadata,
      dryRun: params.options.dryRun,
    });

    const metadataResult = hasMetadata
      ? await client.syncMetadata({
          locales: params.playLocales,
          ...(uploadResult.editId !== null ? { editId: uploadResult.editId } : {}),
          commit: !params.options.publish,
          dryRun: params.options.dryRun,
        })
      : undefined;

    if (!params.options.publish) {
      return {
        ok: true,
        store: "play",
        stage: "upload",
        status: uploadResult.status,
        upload: uploadResult,
        ...(metadataResult !== undefined ? { metadata: metadataResult } : {}),
      };
    }

    const userFraction =
      params.options.deployPercentage !== undefined
        ? params.options.deployPercentage / 100
        : undefined;

    const publishResult = await client.publishTrack({
      editId: uploadResult.editId ?? "dry-run-edit-id",
      versionCode: uploadResult.versionCode ?? 0,
      track,
      releaseStatus: params.storeConfig.releaseStatus,
      defaultLocale: params.storeConfig.defaultLocale,
      ...(userFraction !== undefined ? { userFraction } : {}),
      ...(params.options.versionName !== undefined
        ? { releaseName: params.options.versionName }
        : {}),
      ...(params.options.releaseNotes !== undefined
        ? { releaseNotes: params.options.releaseNotes }
        : {}),
      dryRun: params.options.dryRun,
    });

    return {
      ok: true,
      store: "play",
      stage: "publish",
      status: publishResult.status,
      upload: uploadResult,
      ...(metadataResult !== undefined ? { metadata: metadataResult } : {}),
      publish: publishResult,
    };
  } catch (error) {
    if (error instanceof PlayAdapterError) {
      return {
        ok: false,
        store: "play",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.code,
        nextStep: error.nextStep,
        statusCode: error.statusCode,
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "Google Play deployment failed.";
    return {
      ok: false,
      store: "play",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "PLAY_DEPLOY_ERROR",
      nextStep: "Inspect Google Play configuration and retry.",
      details: { message },
    };
  }
}

async function deployAppleStore(params: {
  readonly cwd: string;
  readonly storeConfig: AppleStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
  readonly appleLocales?: readonly AppleLocaleMetadata[];
}): Promise<StoreDeployOutcome> {
  const resolved = resolveAppleCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "apple",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  try {
    const client = createAscV1Client({
      credentials: resolved,
      defaultLocale: params.storeConfig.defaultLocale,
      ...(params.options.ascApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.ascApiBaseUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
      ...(params.options.nowMs !== undefined ? { nowMs: params.options.nowMs } : {}),
    });

    const resolvedArtifact = resolveArtifactPath(
      params.cwd,
      params.storeConfig.artifactPath,
      "apple",
    );
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "apple",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: params.storeConfig.artifactPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }

    const uploadResult = await client.uploadBuild({
      artifactPath: resolvedArtifact.path,
      platform: params.storeConfig.platform,
      ...(params.options.versionName !== undefined
        ? { versionName: params.options.versionName }
        : {}),
      ...(params.options.buildNumber !== undefined
        ? { buildNumber: params.options.buildNumber }
        : {}),
      dryRun: params.options.dryRun,
      ...(params.options.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.options.pollIntervalMs }
        : {}),
      ...(params.options.maxPollAttempts !== undefined
        ? { maxPollAttempts: params.options.maxPollAttempts }
        : {}),
    });

    const hasMetadata = params.appleLocales !== undefined && params.appleLocales.length > 0;
    const versionString = params.options.versionName ?? uploadResult.versionName;
    const metadataResult = hasMetadata
      ? await client.syncMetadata({
          locales: params.appleLocales,
          platform: params.storeConfig.platform,
          ...(versionString !== undefined ? { versionString } : {}),
          dryRun: params.options.dryRun,
        })
      : undefined;

    if (!params.options.publish) {
      return {
        ok: true,
        store: "apple",
        stage: "upload",
        status: uploadResult.status,
        upload: uploadResult,
        ...(metadataResult !== undefined ? { metadata: metadataResult } : {}),
      };
    }

    const distribution = params.options.distribution ?? params.storeConfig.distribution;
    const publishResult = await client.submitRelease({
      distribution,
      platform: params.storeConfig.platform,
      versionName: versionString,
      buildNumber: params.options.buildNumber ?? uploadResult.buildNumber,
      locale: params.storeConfig.defaultLocale,
      ...(uploadResult.buildId !== null ? { buildId: uploadResult.buildId } : {}),
      ...(params.options.releaseNotes !== undefined
        ? { releaseNotes: params.options.releaseNotes }
        : {}),
      ...(params.options.approvalNotes !== undefined
        ? { approvalNotes: params.options.approvalNotes }
        : {}),
      ...(params.storeConfig.betaGroupIds !== undefined
        ? { betaGroupIds: params.storeConfig.betaGroupIds }
        : {}),
      dryRun: params.options.dryRun,
    });

    return {
      ok: true,
      store: "apple",
      stage: "publish",
      status: publishResult.status,
      upload: uploadResult,
      ...(metadataResult !== undefined ? { metadata: metadataResult } : {}),
      publish: publishResult,
    };
  } catch (error) {
    if (error instanceof AscAdapterError) {
      return {
        ok: false,
        store: "apple",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.code,
        nextStep: error.nextStep,
        statusCode: error.statusCode,
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "Apple App Store deployment failed.";
    return {
      ok: false,
      store: "apple",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "ASC_DEPLOY_ERROR",
      nextStep: "Inspect Apple App Store Connect configuration and retry.",
      details: { message },
    };
  }
}

function readPackageVersionFallback(cwd: string): string | undefined {
  const pkgPath = resolve(cwd, "package.json");
  if (!existsSync(pkgPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    return typeof parsed.version === "string" && parsed.version.trim().length > 0
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

async function deployGithubStore(params: {
  readonly cwd: string;
  readonly storeConfig: GithubReleasesStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunDeployOptions;
}): Promise<StoreDeployOutcome> {
  const resolved = resolveGithubCredentials(params.env, params.storeConfig);
  if (!resolved.ok) {
    return {
      ok: false,
      store: "github",
      stage: "config",
      status: "FAILED",
      actionRequired: resolved.actionRequired,
      errorCode: resolved.errorCode,
      nextStep: resolved.nextStep,
      details: {
        missingKeys: resolved.missingKeys,
      },
    };
  }

  const configuredPaths = collectConfiguredGithubArtifactPaths(params.storeConfig);
  const resolvedArtifactPaths: string[] = [];
  for (const configuredPath of configuredPaths) {
    const resolvedArtifact = resolveArtifactPath(params.cwd, configuredPath, "github");
    if (!resolvedArtifact.ok) {
      return {
        ok: false,
        store: "github",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: resolvedArtifact.errorCode,
        nextStep: resolvedArtifact.nextStep,
        details: {
          artifactPath: configuredPath,
          matches: resolvedArtifact.matches,
          message: resolvedArtifact.message,
        },
      };
    }
    resolvedArtifactPaths.push(resolvedArtifact.path);
  }

  try {
    const version = params.options.versionName ?? readPackageVersionFallback(params.cwd);
    const tagName =
      params.options.tag ?? resolveGithubTagName(params.storeConfig.tagPattern, version);
    const releaseName = resolveGithubTagName(params.storeConfig.releaseNamePattern, version);
    const effectiveDraft = params.options.publish ? params.storeConfig.draft : true;

    const client = createGithubReleasesClient({
      credentials: resolved,
      ...(params.options.githubApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.githubApiBaseUrl }
        : {}),
      ...(params.options.githubUploadsBaseUrl !== undefined
        ? { uploadsBaseUrl: params.options.githubUploadsBaseUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
    });

    const deployOptions = {
      tagName,
      releaseName,
      ...(params.options.releaseNotes !== undefined ? { body: params.options.releaseNotes } : {}),
      ...(params.storeConfig.targetCommitish !== undefined
        ? { targetCommitish: params.storeConfig.targetCommitish }
        : {}),
      draft: effectiveDraft,
      prerelease: params.storeConfig.prerelease,
      generateReleaseNotes: params.storeConfig.generateReleaseNotes,
      overwriteAssets: params.storeConfig.overwriteAssets,
      artifactPaths: resolvedArtifactPaths,
    };

    if (params.options.dryRun) {
      const previews = client.previewDeploy(deployOptions);
      const dryRunResult: GithubDeployResult = {
        ok: true,
        owner: resolved.owner,
        repo: resolved.repo,
        releaseId: 0,
        tagName,
        releaseName,
        htmlUrl: `https://github.com/${resolved.owner}/${resolved.repo}/releases/tag/${encodeURIComponent(tagName)}`,
        draft: effectiveDraft,
        prerelease: params.storeConfig.prerelease,
        created: true,
        status: effectiveDraft
          ? "DRAFT"
          : params.storeConfig.prerelease
            ? "PRERELEASE"
            : "PUBLISHED",
        assets: [],
        uploadedAt: new Date().toISOString(),
      };
      return {
        ok: true,
        store: "github",
        stage: params.options.publish ? "publish" : "upload",
        status: "DRY_RUN_OK",
        upload: {
          ...dryRunResult,
          requests: previews,
        } as GithubDeployResult,
      };
    }

    const result = await client.deployRelease(deployOptions);
    if (!params.options.publish) {
      return {
        ok: true,
        store: "github",
        stage: "upload",
        status: "UPLOADED",
        upload: result,
      };
    }

    return {
      ok: true,
      store: "github",
      stage: "publish",
      status: result.status,
      upload: result,
      publish: result,
    };
  } catch (error) {
    if (error instanceof GithubAdapterError) {
      return {
        ok: false,
        store: "github",
        stage: error.stage,
        status: "FAILED",
        actionRequired: error.actionRequired,
        errorCode: error.code,
        nextStep: error.nextStep,
        ...(error.httpStatus !== undefined ? { statusCode: error.httpStatus } : {}),
        details: {
          message: error.message,
          ...error.details,
        },
      };
    }

    const message =
      error instanceof Error ? scrubString(error.message) : "GitHub Releases deployment failed.";
    return {
      ok: false,
      store: "github",
      stage: "upload",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "GITHUB_DEPLOY_ERROR",
      nextStep: "Inspect GitHub Releases configuration and retry.",
      details: { message },
    };
  }
}

function summarizeSuccessStatus(
  outcomes: readonly StoreDeploySuccess[],
  dryRun: boolean,
  publish: boolean,
): { readonly stage: "upload" | "publish"; readonly status: string; readonly nextStep: string } {
  if (dryRun) {
    return {
      stage: publish ? "publish" : "upload",
      status: "DRY_RUN_OK",
      nextStep: publish
        ? "Dry-run passed with publish previews. Re-run with `--publish` (without `--dry-run`) after human confirmation."
        : "Dry-run upload check passed. Re-run with `--publish` (without `--dry-run`) to submit to the store.",
    };
  }

  if (!publish) {
    return {
      stage: "upload",
      status: "UPLOADED",
      nextStep:
        "Packages uploaded to store draft/validation. Re-run with `--publish` after review to submit for publication.",
    };
  }

  const statuses = outcomes.map((outcome) => outcome.status);
  const allPublished = statuses.every((s) => s === "PUBLISHED");
  const status = allPublished
    ? "PUBLISHED"
    : statuses.some((s) => s === "PENDING_REVIEW")
      ? "PENDING_REVIEW"
      : (statuses[0] ?? "PUBLISHED");

  return {
    stage: "publish",
    status,
    nextStep: "Run `agent-fastlane status --json` to monitor store review and publication state.",
  };
}

export async function runDeploy(options: RunDeployOptions): Promise<CliEnvelope> {
  const percentageError = validateDeployPercentage(options.deployPercentage);
  if (percentageError !== null) {
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "INVALID_DEPLOY_PERCENTAGE",
      nextStep: "Provide --deploy-percentage as a number between 1 and 100.",
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        message: percentageError,
      },
    });
  }

  const loadedConfig = loadConfig({
    cwd: options.cwd,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  if (!loadedConfig.ok) {
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: loadedConfig.errorCode,
      nextStep: loadedConfig.nextStep,
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath: loadedConfig.configPath,
        message: loadedConfig.message,
        issues: loadedConfig.issues,
      },
    });
  }

  const { config, configPath } = loadedConfig;
  const dotenvPath = options.dotenvPath ?? resolve(options.cwd, ".env");

  let validatedEnv: ValidatedEnv;
  try {
    validatedEnv = loadValidatedEnv({
      dotenvPath,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  } catch (error) {
    const message =
      error instanceof Error ? scrubString(error.message) : "Environment validation failed.";
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "human",
      errorCode: "ENV_VALIDATION_ERROR",
      nextStep:
        "Fix invalid CWS_*, AMO_*, PLAY_*, or ASC_* values in .env or environment variables.",
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath,
        message,
      },
    });
  }

  const targetStores = resolveTargetStores(config, options.store);
  if (targetStores.length === 0) {
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "STORE_NOT_CONFIGURED",
      nextStep: `No enabled store targets match --stores=${options.store} in ${configPath}.`,
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath,
      },
    });
  }

  const preflightEnvelope = await runPreflight({
    cwd: options.cwd,
    store: options.store,
    dryRun: options.dryRun,
    configPath,
    dotenvPath,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.commandRunner !== undefined ? { commandRunner: options.commandRunner } : {}),
    ...(options.gateTimeoutMs !== undefined ? { gateTimeoutMs: options.gateTimeoutMs } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.httpTimeoutMs !== undefined ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
  });

  if (!preflightEnvelope.ok) {
    const browserFallback = preflightEnvelope.details.browserFallback;
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: preflightEnvelope.stage,
      actionRequired: preflightEnvelope.actionRequired,
      errorCode: preflightEnvelope.errorCode ?? "PREFLIGHT_FAILED",
      nextStep:
        preflightEnvelope.nextStep ??
        "Fix preflight errors before running `agent-fastlane deploy`.",
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath,
        ...(browserFallback !== undefined ? { browserFallback } : {}),
        preflight: preflightEnvelope.details,
      },
    });
  }

  const metadataAudit = options.syncMetadata
    ? auditMetadata({ cwd: options.cwd, config, scope: options.store })
    : null;

  if (metadataAudit !== null && !metadataAudit.checked) {
    return buildDeployFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "METADATA_NOT_CONFIGURED",
      nextStep:
        "Set stores.play.metadataDir and/or stores.apple.metadataDir in agent-fastlane.config.json, or omit --sync-metadata.",
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath,
      },
    });
  }

  const storeOutcomes: Record<string, StoreDeployOutcome> = {};
  const successes: StoreDeploySuccess[] = [];
  const failures: StoreDeployFailure[] = [];

  for (const targetStore of targetStores) {
    let outcome: StoreDeployOutcome;
    if (targetStore === "chrome" && config.stores.chrome !== undefined) {
      outcome = await deployChromeStore({
        cwd: options.cwd,
        storeConfig: config.stores.chrome,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "edge" && config.stores.edge !== undefined) {
      outcome = await deployEdgeStore({
        cwd: options.cwd,
        storeConfig: config.stores.edge,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "firefox" && config.stores.firefox !== undefined) {
      outcome = await deployFirefoxStore({
        cwd: options.cwd,
        storeConfig: config.stores.firefox,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "play" && config.stores.play !== undefined) {
      outcome = await deployPlayStore({
        cwd: options.cwd,
        storeConfig: config.stores.play,
        env: validatedEnv,
        options,
        ...(metadataAudit !== null && metadataAudit.playLocales.length > 0
          ? { playLocales: metadataAudit.playLocales }
          : {}),
      });
    } else if (targetStore === "apple" && config.stores.apple !== undefined) {
      outcome = await deployAppleStore({
        cwd: options.cwd,
        storeConfig: config.stores.apple,
        env: validatedEnv,
        options,
        ...(metadataAudit !== null && metadataAudit.appleLocales.length > 0
          ? { appleLocales: metadataAudit.appleLocales }
          : {}),
      });
    } else if (targetStore === "github" && config.stores.github !== undefined) {
      outcome = await deployGithubStore({
        cwd: options.cwd,
        storeConfig: config.stores.github,
        env: validatedEnv,
        options,
      });
    } else {
      continue;
    }

    storeOutcomes[targetStore] = outcome;
    if (outcome.ok) {
      successes.push(outcome);
    } else {
      failures.push(outcome);
    }
  }

  const primaryFailure = failures[0];
  if (primaryFailure !== undefined) {
    const partialFailure = successes.length > 0;
    const anyHumanRequired = failures.some((failure) => failure.actionRequired === "human");
    const actionRequired: ActionRequired = anyHumanRequired ? "human" : "agent";
    const hasMissingFirstListing = failures.some(
      (failure) => failure.errorCode === "MISSING_FIRST_LISTING",
    );

    return buildDeployFailureEnvelope({
      store: options.store,
      stage: primaryFailure.stage,
      status: partialFailure ? "PARTIAL_FAILURE" : "FAILED",
      actionRequired,
      errorCode: failures.length === 1 ? primaryFailure.errorCode : "MULTI_STORE_DEPLOY_FAILED",
      nextStep:
        failures.length === 1
          ? primaryFailure.nextStep
          : failures.map((f) => `[${f.store}] ${f.nextStep}`).join(" "),
      details: {
        dryRun: options.dryRun,
        publish: options.publish,
        configPath,
        targetStores,
        ...(hasMissingFirstListing
          ? {
              browserFallback: buildChromeBrowserFallback({
                cwd: options.cwd,
                ...(config.stores.chrome !== undefined
                  ? { storeConfig: config.stores.chrome }
                  : {}),
                ...(config.privacyPolicyUrl !== undefined
                  ? { privacyPolicyUrl: config.privacyPolicyUrl }
                  : {}),
              }),
            }
          : {}),
        stores: storeOutcomes,
        preflight: preflightEnvelope.details,
      },
    });
  }

  const summary = summarizeSuccessStatus(successes, options.dryRun, options.publish);
  return createEnvelope({
    ok: true,
    command: "deploy",
    store: options.store,
    stage: summary.stage,
    status: summary.status,
    actionRequired: "none",
    errorCode: null,
    nextStep: summary.nextStep,
    details: {
      dryRun: options.dryRun,
      publish: options.publish,
      configPath,
      targetStores,
      stores: storeOutcomes,
      preflight: preflightEnvelope.details,
    },
  });
}
