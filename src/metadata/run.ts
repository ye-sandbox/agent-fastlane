import { resolve } from "node:path";
import {
  AscAdapterError,
  type AscMetadataSyncResult,
  createAscV1Client,
  createPlayV3Client,
  PlayAdapterError,
  type PlayMetadataSyncResult,
} from "../adapters/index.js";
import {
  loadValidatedEnv,
  resolveAppleCredentials,
  resolvePlayCredentials,
  type ValidatedEnv,
} from "../config/env.js";
import { loadConfig } from "../config/load.js";
import type { AppleStoreConfig, PlayStoreConfig } from "../config/schema.js";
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
import {
  type AppleLocaleMetadata,
  auditMetadata,
  type PlayLocaleMetadata,
} from "../preflight/metadata.js";

export interface RunMetadataOptions {
  readonly cwd: string;
  readonly subcommand?: string;
  readonly store: StoreScope;
  readonly dryRun: boolean;
  readonly configPath?: string;
  readonly dotenvPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly versionName?: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly httpTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly playApiBaseUrl?: string;
  readonly playOauthTokenUrl?: string;
  readonly ascApiBaseUrl?: string;
}

export interface StoreMetadataSyncSuccess {
  readonly ok: true;
  readonly store: "play" | "apple";
  readonly stage: "metadata";
  readonly status: "METADATA_SYNCED" | "DRY_RUN_OK";
  readonly sync: PlayMetadataSyncResult | AscMetadataSyncResult;
}

export interface StoreMetadataSyncFailure {
  readonly ok: false;
  readonly store: "play" | "apple";
  readonly stage: LifecycleStage;
  readonly status: "FAILED";
  readonly actionRequired: ActionRequired;
  readonly errorCode: string;
  readonly nextStep: string;
  readonly statusCode?: number | null;
  readonly details: Record<string, unknown>;
}

export type StoreMetadataSyncOutcome = StoreMetadataSyncSuccess | StoreMetadataSyncFailure;

function buildMetadataFailureEnvelope(params: {
  readonly store: StoreScope;
  readonly stage: LifecycleStage;
  readonly actionRequired: ActionRequired;
  readonly errorCode: string;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;
}): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "metadata",
    store: params.store,
    stage: params.stage,
    status: "FAILED",
    actionRequired: params.actionRequired,
    errorCode: params.errorCode,
    nextStep: params.nextStep,
    details: params.details,
  });
}

async function syncPlayStoreMetadata(params: {
  readonly playConfig: PlayStoreConfig;
  readonly env: ValidatedEnv;
  readonly locales: readonly PlayLocaleMetadata[];
  readonly dryRun: boolean;
  readonly options: RunMetadataOptions;
}): Promise<StoreMetadataSyncOutcome> {
  const credentials = resolvePlayCredentials(params.env, params.playConfig);
  if (!credentials.ok) {
    return {
      ok: false,
      store: "play",
      stage: "config",
      status: "FAILED",
      actionRequired: "human",
      errorCode: credentials.errorCode,
      nextStep: credentials.nextStep,
      details: {
        missingKeys: credentials.missingKeys,
      },
    };
  }

  const client = createPlayV3Client({
    credentials,
    defaultLocale: params.playConfig.defaultLocale,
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

  try {
    const sync = await client.syncMetadata({
      locales: params.locales,
      dryRun: params.dryRun,
    });
    return {
      ok: true,
      store: "play",
      stage: "metadata",
      status: sync.status,
      sync,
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
          message: scrubString(error.message),
          ...error.details,
        },
      };
    }
    return {
      ok: false,
      store: "play",
      stage: "metadata",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "PLAY_API_ERROR",
      nextStep: "Inspect Google Play metadata sync failure and retry.",
      details: {
        message: error instanceof Error ? scrubString(error.message) : "Play metadata sync failed.",
      },
    };
  }
}

async function syncAppleStoreMetadata(params: {
  readonly appleConfig: AppleStoreConfig;
  readonly env: ValidatedEnv;
  readonly locales: readonly AppleLocaleMetadata[];
  readonly dryRun: boolean;
  readonly options: RunMetadataOptions;
}): Promise<StoreMetadataSyncOutcome> {
  const credentials = resolveAppleCredentials(params.env, params.appleConfig);
  if (!credentials.ok) {
    return {
      ok: false,
      store: "apple",
      stage: "config",
      status: "FAILED",
      actionRequired: "human",
      errorCode: credentials.errorCode,
      nextStep: credentials.nextStep,
      details: {
        missingKeys: credentials.missingKeys,
      },
    };
  }

  const client = createAscV1Client({
    credentials,
    defaultLocale: params.appleConfig.defaultLocale,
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

  try {
    const sync = await client.syncMetadata({
      locales: params.locales,
      platform: params.appleConfig.platform,
      ...(params.options.versionName !== undefined
        ? { versionString: params.options.versionName }
        : {}),
      dryRun: params.dryRun,
    });
    return {
      ok: true,
      store: "apple",
      stage: "metadata",
      status: sync.status,
      sync,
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
          message: scrubString(error.message),
          ...error.details,
        },
      };
    }
    return {
      ok: false,
      store: "apple",
      stage: "metadata",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "ASC_API_ERROR",
      nextStep: "Inspect App Store Connect metadata sync failure and retry.",
      details: {
        message:
          error instanceof Error ? scrubString(error.message) : "Apple metadata sync failed.",
      },
    };
  }
}

export async function runMetadata(options: RunMetadataOptions): Promise<CliEnvelope> {
  const action = (options.subcommand ?? "sync").trim().toLowerCase();
  if (action !== "sync") {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "INVALID_ARGUMENT",
      nextStep: "Use `agent-fastlane metadata sync [--stores play,apple] [--dry-run] [--json]`.",
      details: {
        subcommand: options.subcommand ?? null,
      },
    });
  }

  const loadedConfig = loadConfig({
    cwd: options.cwd,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  if (!loadedConfig.ok) {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: loadedConfig.errorCode,
      nextStep: loadedConfig.nextStep,
      details: {
        dryRun: options.dryRun,
        configPath: loadedConfig.configPath,
        message: loadedConfig.message,
        issues: loadedConfig.issues,
      },
    });
  }

  const { config, configPath } = loadedConfig;

  let validatedEnv: ValidatedEnv;
  try {
    validatedEnv = loadValidatedEnv({
      dotenvPath: options.dotenvPath ?? resolve(options.cwd, ".env"),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  } catch (error) {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "human",
      errorCode: "ENV_VALIDATION_ERROR",
      nextStep:
        "Fix invalid CWS_*, AMO_*, PLAY_*, or ASC_* values in .env or environment variables.",
      details: {
        dryRun: options.dryRun,
        configPath,
        message:
          error instanceof Error ? scrubString(error.message) : "Environment validation failed.",
      },
    });
  }

  const targetStores = resolveTargetStores(config, options.store);
  const mobileStores = targetStores.filter(
    (s): s is "play" | "apple" => s === "play" || s === "apple",
  );
  if (mobileStores.length === 0) {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "STORE_NOT_CONFIGURED",
      nextStep: `No enabled mobile store targets (play, apple) match --stores=${options.store} in ${configPath}.`,
      details: {
        dryRun: options.dryRun,
        configPath,
        targetStores,
      },
    });
  }

  const metadataAudit = auditMetadata({
    cwd: options.cwd,
    config,
    scope: options.store,
  });

  if (!metadataAudit.checked) {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "agent",
      errorCode: "METADATA_NOT_CONFIGURED",
      nextStep:
        "Set stores.play.metadataDir and/or stores.apple.metadataDir in agent-fastlane.config.json.",
      details: {
        dryRun: options.dryRun,
        configPath,
        targetStores: mobileStores,
      },
    });
  }

  if (!metadataAudit.ok && metadataAudit.errorCode !== null) {
    return buildMetadataFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: metadataAudit.errorCode,
      nextStep:
        metadataAudit.nextStep ??
        "Resolve metadata validation errors reported in details.metadata.",
      details: {
        dryRun: options.dryRun,
        configPath,
        metadata: metadataAudit.stores,
      },
    });
  }

  const storeOutcomes: Record<string, StoreMetadataSyncOutcome> = {};
  const failedOutcomes: StoreMetadataSyncFailure[] = [];

  for (const storeName of mobileStores) {
    let outcome: StoreMetadataSyncOutcome | null = null;
    if (
      storeName === "play" &&
      config.stores.play !== undefined &&
      config.stores.play.metadataDir !== undefined
    ) {
      outcome = await syncPlayStoreMetadata({
        playConfig: config.stores.play,
        env: validatedEnv,
        locales: metadataAudit.playLocales,
        dryRun: options.dryRun,
        options,
      });
    } else if (
      storeName === "apple" &&
      config.stores.apple !== undefined &&
      config.stores.apple.metadataDir !== undefined
    ) {
      outcome = await syncAppleStoreMetadata({
        appleConfig: config.stores.apple,
        env: validatedEnv,
        locales: metadataAudit.appleLocales,
        dryRun: options.dryRun,
        options,
      });
    }

    if (outcome !== null) {
      storeOutcomes[storeName] = outcome;
      if (!outcome.ok) {
        failedOutcomes.push(outcome);
      }
    }
  }

  const syncedStores = Object.keys(storeOutcomes) as TargetStore[];
  if (failedOutcomes.length > 0) {
    const primaryFailure = failedOutcomes[0];
    if (primaryFailure !== undefined) {
      return buildMetadataFailureEnvelope({
        store: options.store,
        stage: primaryFailure.stage,
        actionRequired: primaryFailure.actionRequired,
        errorCode: primaryFailure.errorCode,
        nextStep: primaryFailure.nextStep,
        details: {
          dryRun: options.dryRun,
          configPath,
          targetStores: syncedStores,
          metadata: metadataAudit.stores,
          stores: storeOutcomes,
        },
      });
    }
  }

  return createEnvelope({
    ok: true,
    command: "metadata",
    store: options.store,
    stage: "metadata",
    status: options.dryRun ? "DRY_RUN_OK" : "METADATA_SYNCED",
    actionRequired: "none",
    errorCode: null,
    nextStep: options.dryRun
      ? `Re-run \`agent-fastlane metadata sync --stores ${options.store} --json\` without --dry-run to apply metadata and screenshots.`
      : `Metadata and screenshots synced for ${syncedStores.join(", ")}.`,
    details: {
      dryRun: options.dryRun,
      configPath,
      targetStores: syncedStores,
      metadata: metadataAudit.stores,
      stores: storeOutcomes,
    },
  });
}
