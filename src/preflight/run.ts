import { resolve } from "node:path";
import { buildChromeBrowserFallback } from "../config/browser-fallback.js";
import { loadValidatedEnv, type ValidatedEnv } from "../config/env.js";
import { loadConfig } from "../config/load.js";
import {
  type ActionRequired,
  type CliEnvelope,
  createEnvelope,
  type StoreScope,
  scrubString,
} from "../envelope.js";
import type { FetchLike } from "../http/client.js";
import { type CommandRunner, type QualityGatesSummary, runQualityGates } from "./gates.js";
import { auditGithubArtifacts, type GithubAuditSummary } from "./github.js";
import { auditManifests, type ManifestAuditSummary, resolveTargetStores } from "./manifest.js";
import { auditMetadata, type MetadataAuditSummary } from "./metadata.js";
import { auditMobileArtifacts, type MobileAuditSummary } from "./mobile.js";
import { checkPrivacyPolicyUrl, type PrivacyUrlCheckResult } from "./privacy.js";
import { auditSigningAndCredentials, type SigningAuditResult } from "./signing.js";
import { auditFirefoxSourceArchive, type SourceArchiveAuditResult } from "./source-archive.js";

export interface RunPreflightOptions {
  readonly cwd: string;
  readonly store: StoreScope;
  readonly dryRun: boolean;
  readonly configPath?: string;
  readonly dotenvPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly commandRunner?: CommandRunner;
  readonly gateTimeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly httpTimeoutMs?: number;
}

function buildFailureEnvelope(params: {
  readonly store: StoreScope;
  readonly stage: "config" | "preflight";
  readonly actionRequired: ActionRequired;
  readonly errorCode: string;
  readonly nextStep: string;
  readonly details: Record<string, unknown>;
}): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "preflight",
    store: params.store,
    stage: params.stage,
    status: "FAILED",
    actionRequired: params.actionRequired,
    errorCode: params.errorCode,
    nextStep: params.nextStep,
    details: params.details,
  });
}

function collectWarnings(
  manifestAudit: ManifestAuditSummary,
  mobileAudit: MobileAuditSummary,
  metadataAudit: MetadataAuditSummary,
  signingAudit: SigningAuditResult,
  privacyResult: PrivacyUrlCheckResult,
): string[] {
  const warnings = [
    ...manifestAudit.warnings,
    ...mobileAudit.warnings,
    ...metadataAudit.warnings,
    ...signingAudit.warnings,
  ];
  if (privacyResult.warning !== null) {
    warnings.push(privacyResult.warning);
  }
  return warnings;
}

export async function runPreflight(options: RunPreflightOptions): Promise<CliEnvelope> {
  const loadedConfig = loadConfig({
    cwd: options.cwd,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  if (!loadedConfig.ok) {
    return buildFailureEnvelope({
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
    const message =
      error instanceof Error ? scrubString(error.message) : "Environment validation failed.";
    return buildFailureEnvelope({
      store: options.store,
      stage: "config",
      actionRequired: "human",
      errorCode: "ENV_VALIDATION_ERROR",
      nextStep:
        "Fix invalid CWS_*, AMO_*, PLAY_*, or ASC_* values in .env or environment variables.",
      details: {
        dryRun: options.dryRun,
        configPath,
        message,
      },
    });
  }

  const targetStores = resolveTargetStores(config, options.store);
  if (targetStores.length === 0) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: "STORE_NOT_CONFIGURED",
      nextStep: `No enabled store targets match --stores=${options.store} in ${configPath}.`,
      details: {
        dryRun: options.dryRun,
        configPath,
        targetStores,
      },
    });
  }

  const qualityGates: QualityGatesSummary = await runQualityGates({
    cwd: options.cwd,
    qualityGates: config.qualityGates,
    dryRun: options.dryRun,
    ...(options.gateTimeoutMs !== undefined ? { timeoutMs: options.gateTimeoutMs } : {}),
    ...(options.commandRunner !== undefined ? { commandRunner: options.commandRunner } : {}),
  });

  if (!qualityGates.ok && qualityGates.failedGate !== null) {
    const failed = qualityGates.failedGate;
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: "QUALITY_GATE_FAILED",
      nextStep: `Quality gate "${failed.gate}" (${failed.command}) failed with exit code ${String(failed.exitCode)}. Inspect outputTail and resolve the error.`,
      details: {
        dryRun: options.dryRun,
        configPath,
        checkedAt: new Date().toISOString(),
        qualityGates,
      },
    });
  }

  const manifestAudit = auditManifests({
    cwd: options.cwd,
    config,
    env: validatedEnv,
    scope: options.store,
  });

  const mobileAudit = auditMobileArtifacts({
    cwd: options.cwd,
    config,
    env: validatedEnv,
    scope: options.store,
  });

  const githubAudit: GithubAuditSummary = auditGithubArtifacts({
    cwd: options.cwd,
    config,
    scope: options.store,
  });

  const metadataAudit = auditMetadata({
    cwd: options.cwd,
    config,
    scope: options.store,
  });

  const signingAudit = auditSigningAndCredentials({
    cwd: options.cwd,
    env: validatedEnv,
    targetStores,
  });

  const sourceArchive: SourceArchiveAuditResult | null =
    targetStores.includes("firefox") && config.stores.firefox !== undefined
      ? auditFirefoxSourceArchive({
          cwd: options.cwd,
          firefoxConfig: config.stores.firefox,
        })
      : null;

  const requirePrivacyRecommendation =
    manifestAudit.stores.some(
      (s) => s.store === "chrome" || s.store === "edge" || s.hasHostOrDataPermissions,
    ) || mobileAudit.checked;
  const privacyPolicy = await checkPrivacyPolicyUrl({
    requireRecommendation: requirePrivacyRecommendation,
    ...(config.privacyPolicyUrl !== undefined ? { privacyPolicyUrl: config.privacyPolicyUrl } : {}),
    ...(options.httpTimeoutMs !== undefined ? { timeoutMs: options.httpTimeoutMs } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  });

  const warnings = [
    ...collectWarnings(manifestAudit, mobileAudit, metadataAudit, signingAudit, privacyPolicy),
    ...githubAudit.warnings,
  ];
  const details: Record<string, unknown> = {
    dryRun: options.dryRun,
    configPath,
    checkedAt: new Date().toISOString(),
    targetStores,
    qualityGates,
    manifests: manifestAudit.stores,
    mobileArtifacts: mobileAudit.checked ? mobileAudit.stores : null,
    githubArtifacts: githubAudit.checked ? githubAudit.assets : null,
    metadata: metadataAudit.checked ? metadataAudit.stores : null,
    signingHygiene: signingAudit,
    sourceArchive,
    privacyPolicy,
    warnings,
  };

  if (!manifestAudit.ok && manifestAudit.errorCode !== null) {
    if (manifestAudit.errorCode === "MISSING_FIRST_LISTING") {
      details.browserFallback = buildChromeBrowserFallback({
        cwd: options.cwd,
        ...(config.stores.chrome !== undefined ? { storeConfig: config.stores.chrome } : {}),
        ...(config.privacyPolicyUrl !== undefined
          ? { privacyPolicyUrl: config.privacyPolicyUrl }
          : {}),
      });
    }
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: manifestAudit.actionRequired,
      errorCode: manifestAudit.errorCode,
      nextStep:
        manifestAudit.nextStep ?? "Resolve manifest policy errors reported in details.manifests.",
      details,
    });
  }

  if (!mobileAudit.ok && mobileAudit.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: mobileAudit.actionRequired,
      errorCode: mobileAudit.errorCode,
      nextStep:
        mobileAudit.nextStep ??
        "Resolve mobile artifact errors reported in details.mobileArtifacts.",
      details,
    });
  }

  if (!githubAudit.ok && githubAudit.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: githubAudit.actionRequired,
      errorCode: githubAudit.errorCode,
      nextStep:
        githubAudit.nextStep ??
        "Resolve GitHub release asset errors reported in details.githubArtifacts.",
      details,
    });
  }

  if (!metadataAudit.ok && metadataAudit.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: metadataAudit.errorCode,
      nextStep:
        metadataAudit.nextStep ??
        "Resolve metadata validation errors reported in details.metadata.",
      details,
    });
  }

  if (!signingAudit.ok && signingAudit.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: signingAudit.actionRequired,
      errorCode: signingAudit.errorCode,
      nextStep:
        signingAudit.nextStep ??
        "Resolve credential or signing hygiene errors reported in details.signingHygiene.",
      details,
    });
  }

  if (sourceArchive !== null && !sourceArchive.ok && sourceArchive.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: sourceArchive.errorCode,
      nextStep:
        sourceArchive.nextStep ??
        "Resolve Firefox source-code.zip issues reported in details.sourceArchive.",
      details,
    });
  }

  if (!privacyPolicy.ok && privacyPolicy.errorCode !== null) {
    return buildFailureEnvelope({
      store: options.store,
      stage: "preflight",
      actionRequired: "agent",
      errorCode: privacyPolicy.errorCode,
      nextStep:
        privacyPolicy.message ??
        "Ensure privacyPolicyUrl in agent-fastlane.config.json returns HTTP 200.",
      details,
    });
  }

  return createEnvelope({
    ok: true,
    command: "preflight",
    store: options.store,
    stage: "preflight",
    status: options.dryRun ? "DRY_RUN_OK" : "READY",
    actionRequired: "none",
    errorCode: null,
    nextStep: options.dryRun
      ? `Re-run \`agent-fastlane preflight --stores ${options.store} --json\` without --dry-run to execute quality gates, then run \`agent-fastlane deploy --stores ${options.store} --dry-run --json\`.`
      : `Run \`agent-fastlane deploy --stores ${options.store} --dry-run --json\` to preview store submission payloads.`,
    details,
  });
}
