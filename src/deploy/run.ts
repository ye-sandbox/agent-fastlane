import { globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  AmoAdapterError,
  type AmoUploadResult,
  type AmoVersionResult,
  CwsAdapterError,
  type CwsPublishResult,
  type CwsUploadResult,
  createAmoV5Client,
  createCwsV2Client,
} from "../adapters/index.js";
import {
  loadValidatedEnv,
  resolveChromeCredentials,
  resolveFirefoxCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import { loadConfig } from "../config/load.js";
import type { ChromeStoreConfig, FirefoxChannel, FirefoxStoreConfig } from "../config/schema.js";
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
import { resolveTargetStores, type TargetStore } from "../preflight/manifest.js";
import { runPreflight } from "../preflight/run.js";

export interface RunDeployOptions {
  readonly cwd: string;
  readonly store: StoreScope;
  readonly dryRun: boolean;
  readonly publish: boolean;
  readonly configPath?: string;
  readonly dotenvPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly releaseNotes?: string;
  readonly approvalNotes?: string;
  readonly channel?: FirefoxChannel;
  readonly deployPercentage?: number;
  readonly commandRunner?: CommandRunner;
  readonly gateTimeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly httpTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly cwsApiBaseUrl?: string;
  readonly cwsOauthTokenUrl?: string;
  readonly amoApiBaseUrl?: string;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface StoreDeploySuccess {
  readonly ok: true;
  readonly store: TargetStore;
  readonly stage: "upload" | "publish";
  readonly status: string;
  readonly upload: CwsUploadResult | AmoUploadResult;
  readonly publish?: CwsPublishResult | AmoVersionResult;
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

const GLOB_PATTERN_CHARS = /[*?[\]{}]/;

type ResolvedArtifactPath =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly errorCode: "AMBIGUOUS_ARTIFACT" | "ARTIFACT_NOT_FOUND";
      readonly message: string;
      readonly nextStep: string;
      readonly matches: readonly string[];
    };

/** Resolves an artifact path, expanding glob patterns such as `.output/*-chrome.zip`. */
function resolveArtifactPath(
  cwd: string,
  configuredPath: string,
  store: TargetStore,
): ResolvedArtifactPath {
  const trimmed = configuredPath.trim();
  if (!GLOB_PATTERN_CHARS.test(trimmed)) {
    return { ok: true, path: resolve(cwd, trimmed) };
  }

  const matches = globSync(trimmed, { cwd })
    .filter((entry) => {
      try {
        return statSync(resolve(cwd, entry)).isFile();
      } catch {
        return false;
      }
    })
    .sort();

  const firstMatch = matches[0];
  if (firstMatch === undefined) {
    return {
      ok: false,
      errorCode: "ARTIFACT_NOT_FOUND",
      message: `No ${store} package matched glob "${configuredPath}".`,
      nextStep: `Run the ${store} build/package command or update stores.${store}.artifactPath in agent-fastlane.config.json.`,
      matches: [],
    };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      errorCode: "AMBIGUOUS_ARTIFACT",
      message: `Multiple ${store} packages (${matches.length}) matched glob "${configuredPath}": ${matches.join(", ")}.`,
      nextStep: `Narrow stores.${store}.artifactPath in agent-fastlane.config.json so it matches a single archive.`,
      matches,
    };
  }

  return { ok: true, path: resolve(cwd, firstMatch) };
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
      nextStep: "Fix invalid CWS_* or AMO_* values in .env or environment variables.",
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
        preflight: preflightEnvelope.details,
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
    } else if (targetStore === "firefox" && config.stores.firefox !== undefined) {
      outcome = await deployFirefoxStore({
        cwd: options.cwd,
        storeConfig: config.stores.firefox,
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
