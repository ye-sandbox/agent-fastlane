import { existsSync, readFileSync, statSync } from "node:fs";
import { resolveArtifactPath } from "../config/browser-fallback.js";
import type { ValidatedEnv } from "../config/env.js";
import type { AgentFastlaneConfig, AppleStoreConfig, PlayStoreConfig } from "../config/schema.js";
import { type ActionRequired, type StoreScope, scrubString } from "../envelope.js";
import { resolveTargetStores } from "./manifest.js";
import { listZipEntries, type ZipEntryInfo } from "./source-archive.js";

export type MobileStore = "play" | "apple";

export interface MobileFinding {
  readonly store: MobileStore;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export interface MobileStoreAuditResult {
  readonly store: MobileStore;
  readonly ok: boolean;
  readonly artifactPath: string | null;
  readonly byteLength: number | null;
  readonly entryCount: number | null;
  readonly identifier: string | null;
  readonly findings: readonly MobileFinding[];
}

export interface MobileAuditSummary {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly errorCode: string | null;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string | null;
  readonly stores: readonly MobileStoreAuditResult[];
  readonly warnings: readonly string[];
}

function hasPkZipSignature(buffer: Buffer): boolean {
  if (buffer.byteLength < 22) {
    return false;
  }
  const b0 = buffer[0];
  const b1 = buffer[1];
  const b2 = buffer[2];
  const b3 = buffer[3];
  return (
    b0 === 0x50 && b1 === 0x4b && ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06))
  );
}

function inspectMobileArchive(params: {
  readonly cwd: string;
  readonly configuredPath: string;
  readonly store: MobileStore;
  readonly findings: MobileFinding[];
}): {
  readonly artifactPath: string | null;
  readonly byteLength: number | null;
  readonly entries: readonly ZipEntryInfo[] | null;
} {
  const resolved = resolveArtifactPath(params.cwd, params.configuredPath, params.store);
  if (!resolved.ok) {
    params.findings.push({
      store: params.store,
      severity: "error",
      code: resolved.errorCode,
      message: resolved.message,
      field: "artifactPath",
    });
    return { artifactPath: null, byteLength: null, entries: null };
  }

  const fullPath = resolved.path;
  if (!existsSync(fullPath)) {
    params.findings.push({
      store: params.store,
      severity: "error",
      code: "ARTIFACT_NOT_FOUND",
      message: `${params.store} artifact not found at "${fullPath}".`,
      field: "artifactPath",
    });
    return { artifactPath: fullPath, byteLength: null, entries: null };
  }

  let isFile = false;
  try {
    isFile = statSync(fullPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    params.findings.push({
      store: params.store,
      severity: "error",
      code: "INVALID_ARTIFACT",
      message: `${params.store} artifactPath "${fullPath}" must point to a packaged archive file.`,
      field: "artifactPath",
    });
    return { artifactPath: fullPath, byteLength: null, entries: null };
  }

  let buffer: Buffer;
  try {
    buffer = readFileSync(fullPath);
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Unable to read artifact.";
    params.findings.push({
      store: params.store,
      severity: "error",
      code: "INVALID_ARTIFACT",
      message: `Failed to read ${params.store} artifact "${fullPath}": ${reason}`,
      field: "artifactPath",
    });
    return { artifactPath: fullPath, byteLength: null, entries: null };
  }

  if (!hasPkZipSignature(buffer)) {
    params.findings.push({
      store: params.store,
      severity: "error",
      code: "INVALID_ARTIFACT",
      message: `${params.store} artifact "${fullPath}" lacks a valid ZIP archive signature.`,
      field: "artifactPath",
    });
    return { artifactPath: fullPath, byteLength: buffer.byteLength, entries: null };
  }

  try {
    const entries = listZipEntries(buffer);
    if (entries.length === 0) {
      params.findings.push({
        store: params.store,
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: `${params.store} artifact "${fullPath}" is empty.`,
        field: "artifactPath",
      });
      return { artifactPath: fullPath, byteLength: buffer.byteLength, entries: [] };
    }
    return { artifactPath: fullPath, byteLength: buffer.byteLength, entries };
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Malformed archive.";
    if (reason.includes("ZIP64")) {
      params.findings.push({
        store: params.store,
        severity: "warning",
        code: "ZIP64_ARCHIVE",
        message: `${params.store} artifact "${fullPath}" uses ZIP64; deep archive entry audit skipped.`,
        field: "artifactPath",
      });
      return { artifactPath: fullPath, byteLength: buffer.byteLength, entries: null };
    }
    params.findings.push({
      store: params.store,
      severity: "error",
      code: "INVALID_ARTIFACT",
      message: `${params.store} artifact "${fullPath}" could not be parsed: ${reason}`,
      field: "artifactPath",
    });
    return { artifactPath: fullPath, byteLength: buffer.byteLength, entries: null };
  }
}

function auditPlayArtifact(params: {
  readonly cwd: string;
  readonly storeConfig: PlayStoreConfig;
  readonly env: ValidatedEnv;
}): MobileStoreAuditResult {
  const { cwd, storeConfig, env } = params;
  const findings: MobileFinding[] = [];
  const packageName = env.PLAY_PACKAGE_NAME ?? storeConfig.packageName ?? null;

  if (packageName === null) {
    findings.push({
      store: "play",
      severity: "error",
      code: "MISSING_PACKAGE_NAME",
      message:
        "Google Play `packageName` is not configured (`PLAY_PACKAGE_NAME` or `stores.play.packageName`).",
      field: "packageName",
    });
  }

  const archive = inspectMobileArchive({
    cwd,
    configuredPath: storeConfig.artifactPath,
    store: "play",
    findings,
  });

  if (archive.entries !== null && archive.entries.length > 0) {
    const paths = new Set(archive.entries.map((entry) => entry.path));
    if (storeConfig.artifactType === "aab") {
      const hasBundleManifest =
        paths.has("base/manifest/AndroidManifest.xml") || paths.has("BundleConfig.pb");
      if (!hasBundleManifest) {
        findings.push({
          store: "play",
          severity: "error",
          code: "INVALID_ARTIFACT",
          message:
            'Android App Bundle (.aab) must contain "base/manifest/AndroidManifest.xml" or "BundleConfig.pb".',
          field: "artifactPath",
        });
      }
    } else if (!paths.has("AndroidManifest.xml")) {
      findings.push({
        store: "play",
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: 'Android APK (.apk) must contain "AndroidManifest.xml".',
        field: "artifactPath",
      });
    }
  }

  if (storeConfig.track === "production") {
    findings.push({
      store: "play",
      severity: "warning",
      code: "PRODUCTION_TRACK_TARGETED",
      message:
        'Google Play store target is configured for "production" track; verify staged rollout or test on "internal" first.',
      field: "track",
    });
  }

  return {
    store: "play",
    ok: !findings.some((finding) => finding.severity === "error"),
    artifactPath: archive.artifactPath,
    byteLength: archive.byteLength,
    entryCount: archive.entries?.length ?? null,
    identifier: packageName,
    findings,
  };
}

function auditAppleArtifact(params: {
  readonly cwd: string;
  readonly storeConfig: AppleStoreConfig;
  readonly env: ValidatedEnv;
}): MobileStoreAuditResult {
  const { cwd, storeConfig, env } = params;
  const findings: MobileFinding[] = [];
  const appId = env.ASC_APP_ID ?? storeConfig.appId ?? null;
  const bundleId = env.ASC_BUNDLE_ID ?? storeConfig.bundleId ?? null;
  const identifier = appId ?? bundleId;

  if (identifier === null) {
    findings.push({
      store: "apple",
      severity: "error",
      code: "MISSING_APPLE_APP_ID",
      message:
        "Apple App Store identifier is not configured (`ASC_APP_ID` / `ASC_BUNDLE_ID` or `stores.apple.appId` / `stores.apple.bundleId`).",
      field: "bundleId",
    });
  }

  const archive = inspectMobileArchive({
    cwd,
    configuredPath: storeConfig.artifactPath,
    store: "apple",
    findings,
  });

  if (archive.entries !== null && archive.entries.length > 0 && storeConfig.platform !== "MAC_OS") {
    const hasPayloadAppInfo = archive.entries.some((entry) =>
      /^Payload\/[^/]+\.app\/Info\.plist$/i.test(entry.path),
    );
    if (!hasPayloadAppInfo) {
      findings.push({
        store: "apple",
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: 'Apple .ipa archive must contain a "Payload/<App>.app/Info.plist" bundle.',
        field: "artifactPath",
      });
    }
  }

  return {
    store: "apple",
    ok: !findings.some((finding) => finding.severity === "error"),
    artifactPath: archive.artifactPath,
    byteLength: archive.byteLength,
    entryCount: archive.entries?.length ?? null,
    identifier,
    findings,
  };
}

export function auditMobileArtifacts(params: {
  readonly cwd: string;
  readonly config: AgentFastlaneConfig;
  readonly env: ValidatedEnv;
  readonly scope: StoreScope;
}): MobileAuditSummary {
  const targets = resolveTargetStores(params.config, params.scope).filter(
    (store): store is MobileStore => store === "play" || store === "apple",
  );

  if (targets.length === 0) {
    return {
      ok: true,
      checked: false,
      errorCode: null,
      actionRequired: "none",
      nextStep: null,
      stores: [],
      warnings: [],
    };
  }

  const stores: MobileStoreAuditResult[] = [];
  for (const target of targets) {
    if (target === "play" && params.config.stores.play !== undefined) {
      stores.push(
        auditPlayArtifact({
          cwd: params.cwd,
          storeConfig: params.config.stores.play,
          env: params.env,
        }),
      );
    }
    if (target === "apple" && params.config.stores.apple !== undefined) {
      stores.push(
        auditAppleArtifact({
          cwd: params.cwd,
          storeConfig: params.config.stores.apple,
          env: params.env,
        }),
      );
    }
  }

  const errors = stores.flatMap((s) => s.findings.filter((f) => f.severity === "error"));
  const warnings = stores.flatMap((s) =>
    s.findings.filter((f) => f.severity === "warning").map((f) => `[${f.store}] ${f.message}`),
  );

  const firstError = errors[0];
  if (firstError !== undefined) {
    return {
      ok: false,
      checked: true,
      errorCode: firstError.code,
      actionRequired: "agent",
      nextStep: `Fix [${firstError.store}] ${firstError.message}`,
      stores,
      warnings,
    };
  }

  return {
    ok: true,
    checked: true,
    errorCode: null,
    actionRequired: "none",
    nextStep: null,
    stores,
    warnings,
  };
}
