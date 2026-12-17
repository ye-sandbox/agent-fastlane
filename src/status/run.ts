import { resolve } from "node:path";
import {
  AmoAdapterError,
  type AmoFetchStatusResult,
  AscAdapterError,
  type AscFetchStatusResult,
  CwsAdapterError,
  type CwsFetchStatusResult,
  createAmoV5Client,
  createAscV1Client,
  createCwsV2Client,
  createEdgeV1Client,
  createGithubReleasesClient,
  createPlayV3Client,
  EdgeAdapterError,
  type EdgeFetchStatusResult,
  GithubAdapterError,
  type GithubFetchStatusResult,
  PlayAdapterError,
  type PlayFetchStatusResult,
  resolveGithubTagName,
} from "../adapters/index.js";
import { buildChromeBrowserFallback } from "../config/browser-fallback.js";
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
  AppleStoreConfig,
  ChromeStoreConfig,
  EdgeStoreConfig,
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
import { resolveTargetStores, type TargetStore } from "../preflight/manifest.js";

export interface RunStatusOptions {
  readonly cwd: string;
  readonly store: StoreScope;
  readonly configPath?: string;
  readonly dotenvPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  readonly tag?: string;
  readonly versionName?: string;
}

export interface StoreStatusSuccess {
  readonly ok: true;
  readonly store: TargetStore;
  readonly stage: "status";
  readonly status: string;
  readonly result:
    | CwsFetchStatusResult
    | EdgeFetchStatusResult
    | AmoFetchStatusResult
    | PlayFetchStatusResult
    | AscFetchStatusResult
    | GithubFetchStatusResult;
}

export interface StoreStatusFailure {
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

export type StoreStatusOutcome = StoreStatusSuccess | StoreStatusFailure;

function buildStatusFailureEnvelope(params: {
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
    command: "status",
    store: params.store,
    stage: params.stage,
    status: params.status ?? "FAILED",
    actionRequired: params.actionRequired,
    errorCode: params.errorCode,
    nextStep: params.nextStep,
    details: params.details,
  });
}

async function fetchChromeStatus(params: {
  readonly storeConfig: ChromeStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

    const result = await client.fetchStatus();
    return {
      ok: true,
      store: "chrome",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "Chrome Web Store status check failed.";
    return {
      ok: false,
      store: "chrome",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CWS_STATUS_ERROR",
      nextStep: "Inspect Chrome Web Store credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

async function fetchEdgeStatus(params: {
  readonly storeConfig: EdgeStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

    const result = await client.fetchStatus();
    return {
      ok: true,
      store: "edge",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "Edge Add-ons status check failed.";
    return {
      ok: false,
      store: "edge",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "EDGE_STATUS_ERROR",
      nextStep: "Inspect Edge Add-ons credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

async function fetchFirefoxStatus(params: {
  readonly storeConfig: FirefoxStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

    const result = await client.fetchStatus();
    return {
      ok: true,
      store: "firefox",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "Firefox AMO status check failed.";
    return {
      ok: false,
      store: "firefox",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "AMO_STATUS_ERROR",
      nextStep: "Inspect Firefox AMO credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

async function fetchPlayStatus(params: {
  readonly storeConfig: PlayStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

    const result = await client.fetchStatus({ track: params.storeConfig.track });
    return {
      ok: true,
      store: "play",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "Google Play status check failed.";
    return {
      ok: false,
      store: "play",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "PLAY_STATUS_ERROR",
      nextStep: "Inspect Google Play credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

async function fetchAppleStatus(params: {
  readonly storeConfig: AppleStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

    const result = await client.fetchStatus({ platform: params.storeConfig.platform });
    return {
      ok: true,
      store: "apple",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "Apple App Store status check failed.";
    return {
      ok: false,
      store: "apple",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "ASC_STATUS_ERROR",
      nextStep: "Inspect Apple App Store Connect credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

async function fetchGithubStatus(params: {
  readonly storeConfig: GithubReleasesStoreConfig;
  readonly env: ValidatedEnv;
  readonly options: RunStatusOptions;
}): Promise<StoreStatusOutcome> {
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

  try {
    const client = createGithubReleasesClient({
      credentials: resolved,
      ...(params.options.githubApiBaseUrl !== undefined
        ? { apiBaseUrl: params.options.githubApiBaseUrl }
        : {}),
      ...(params.options.fetchImpl !== undefined ? { fetchImpl: params.options.fetchImpl } : {}),
      ...(params.options.sleep !== undefined ? { sleep: params.options.sleep } : {}),
      ...(params.options.httpTimeoutMs !== undefined
        ? { timeoutMs: params.options.httpTimeoutMs }
        : {}),
    });

    const tagName =
      params.options.tag ??
      (params.options.versionName !== undefined
        ? resolveGithubTagName(params.storeConfig.tagPattern, params.options.versionName)
        : undefined);

    const result = await client.fetchStatus({
      ...(tagName !== undefined ? { tagName } : {}),
    });
    return {
      ok: true,
      store: "github",
      stage: "status",
      status: result.status,
      result,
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
      error instanceof Error ? scrubString(error.message) : "GitHub Releases status check failed.";
    return {
      ok: false,
      store: "github",
      stage: "status",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "GITHUB_STATUS_ERROR",
      nextStep: "Inspect GitHub Releases credentials and retry `agent-fastlane status`.",
      details: { message },
    };
  }
}

function summarizeStatusSuccess(outcomes: readonly StoreStatusSuccess[]): {
  readonly status: string;
  readonly nextStep: string | null;
} {
  if (outcomes.length === 1 && outcomes[0] !== undefined) {
    const only = outcomes[0];
    return {
      status: only.status,
      nextStep:
        only.status === "PENDING_REVIEW"
          ? "Submission is pending store review. Re-run `agent-fastlane status --json` later to check for approval."
          : null,
    };
  }

  const statuses = outcomes.map((o) => o.status);
  if (statuses.every((s) => s === "PUBLISHED")) {
    return { status: "PUBLISHED", nextStep: null };
  }
  if (statuses.some((s) => s === "PENDING_REVIEW")) {
    return {
      status: "PENDING_REVIEW",
      nextStep:
        "One or more store submissions are pending review. Re-run `agent-fastlane status --json` later.",
    };
  }
  if (statuses.some((s) => s === "REJECTED")) {
    return {
      status: "REJECTED",
      nextStep: "Inspect rejected store status details, fix policy/manifest issues, and re-deploy.",
    };
  }
  return {
    status: "OK",
    nextStep: null,
  };
}

export async function runStatus(options: RunStatusOptions): Promise<CliEnvelope> {
  const loadedConfig = loadConfig({
    cwd: options.cwd,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  if (!loadedConfig.ok) {
    return buildStatusFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: loadedConfig.errorCode,
      nextStep: loadedConfig.nextStep,
      details: {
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
    return buildStatusFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "human",
      errorCode: "ENV_VALIDATION_ERROR",
      nextStep:
        "Fix invalid CWS_*, AMO_*, PLAY_*, or ASC_* values in .env or environment variables.",
      details: {
        configPath,
        message,
      },
    });
  }

  const targetStores = resolveTargetStores(config, options.store);
  if (targetStores.length === 0) {
    return buildStatusFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "STORE_NOT_CONFIGURED",
      nextStep: `No enabled store targets match --stores=${options.store} in ${configPath}.`,
      details: {
        configPath,
      },
    });
  }

  const storeOutcomes: Record<string, StoreStatusOutcome> = {};
  const successes: StoreStatusSuccess[] = [];
  const failures: StoreStatusFailure[] = [];

  for (const targetStore of targetStores) {
    let outcome: StoreStatusOutcome;
    if (targetStore === "chrome" && config.stores.chrome !== undefined) {
      outcome = await fetchChromeStatus({
        storeConfig: config.stores.chrome,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "edge" && config.stores.edge !== undefined) {
      outcome = await fetchEdgeStatus({
        storeConfig: config.stores.edge,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "firefox" && config.stores.firefox !== undefined) {
      outcome = await fetchFirefoxStatus({
        storeConfig: config.stores.firefox,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "play" && config.stores.play !== undefined) {
      outcome = await fetchPlayStatus({
        storeConfig: config.stores.play,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "apple" && config.stores.apple !== undefined) {
      outcome = await fetchAppleStatus({
        storeConfig: config.stores.apple,
        env: validatedEnv,
        options,
      });
    } else if (targetStore === "github" && config.stores.github !== undefined) {
      outcome = await fetchGithubStatus({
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
    const hasMissingFirstListing = failures.some(
      (failure) => failure.errorCode === "MISSING_FIRST_LISTING",
    );
    return buildStatusFailureEnvelope({
      store: options.store,
      stage: primaryFailure.stage,
      status: partialFailure ? "PARTIAL_FAILURE" : "FAILED",
      actionRequired: anyHumanRequired ? "human" : "agent",
      errorCode: failures.length === 1 ? primaryFailure.errorCode : "MULTI_STORE_STATUS_FAILED",
      nextStep:
        failures.length === 1
          ? primaryFailure.nextStep
          : failures.map((f) => `[${f.store}] ${f.nextStep}`).join(" "),
      details: {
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
      },
    });
  }

  const summary = summarizeStatusSuccess(successes);
  return createEnvelope({
    ok: true,
    command: "status",
    store: options.store,
    stage: "status",
    status: summary.status,
    actionRequired: "none",
    errorCode: null,
    nextStep: summary.nextStep,
    details: {
      configPath,
      targetStores,
      stores: storeOutcomes,
    },
  });
}
