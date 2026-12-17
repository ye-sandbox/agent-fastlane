import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { SUPPORTED_GITHUB_ASSET_EXTENSIONS } from "../adapters/github-releases.js";
import { resolveArtifactPath } from "../config/browser-fallback.js";
import type { AgentFastlaneConfig, GithubReleasesStoreConfig } from "../config/schema.js";
import type { ActionRequired, StoreScope } from "../envelope.js";
import { resolveTargetStores } from "./manifest.js";

export interface GithubArtifactFinding {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly artifactPath: string;
}

export interface GithubArtifactEntry {
  readonly configuredPath: string;
  readonly resolvedPath: string | null;
  readonly byteLength: number | null;
  readonly extension: string | null;
  readonly ok: boolean;
}

export interface GithubAuditSummary {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly errorCode: string | null;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string | null;
  readonly assets: readonly GithubArtifactEntry[];
  readonly findings: readonly GithubArtifactFinding[];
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

export function collectConfiguredGithubArtifactPaths(
  storeConfig: GithubReleasesStoreConfig,
): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of [storeConfig.artifactPath, ...(storeConfig.artifactPaths ?? [])]) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      result.push(candidate);
    }
  }
  return result;
}

export function auditGithubArtifacts(params: {
  readonly cwd: string;
  readonly config: AgentFastlaneConfig;
  readonly scope: StoreScope;
}): GithubAuditSummary {
  const targets = resolveTargetStores(params.config, params.scope);
  const githubConfig = params.config.stores.github;
  if (!targets.includes("github") || githubConfig === undefined) {
    return {
      ok: true,
      checked: false,
      errorCode: null,
      actionRequired: "none",
      nextStep: null,
      assets: [],
      findings: [],
      warnings: [],
    };
  }

  const configuredPaths = collectConfiguredGithubArtifactPaths(githubConfig);
  const assets: GithubArtifactEntry[] = [];
  const findings: GithubArtifactFinding[] = [];
  const warnings: string[] = [];

  for (const configuredPath of configuredPaths) {
    const resolved = resolveArtifactPath(params.cwd, configuredPath, "github");
    if (!resolved.ok) {
      findings.push({
        severity: "error",
        code: resolved.errorCode,
        message: resolved.message,
        artifactPath: configuredPath,
      });
      assets.push({
        configuredPath,
        resolvedPath: null,
        byteLength: null,
        extension: null,
        ok: false,
      });
      continue;
    }

    const fullPath = resolved.path;
    if (!existsSync(fullPath)) {
      findings.push({
        severity: "error",
        code: "ARTIFACT_NOT_FOUND",
        message: `GitHub release asset not found at ${fullPath}.`,
        artifactPath: configuredPath,
      });
      assets.push({
        configuredPath,
        resolvedPath: fullPath,
        byteLength: null,
        extension: null,
        ok: false,
      });
      continue;
    }

    const stats = statSync(fullPath);
    const ext = extname(fullPath).toLowerCase();
    if (!stats.isFile() || stats.size === 0) {
      findings.push({
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: `GitHub release asset at ${fullPath} must be a non-empty file.`,
        artifactPath: configuredPath,
      });
      assets.push({
        configuredPath,
        resolvedPath: fullPath,
        byteLength: stats.size,
        extension: ext || null,
        ok: false,
      });
      continue;
    }

    if (!SUPPORTED_GITHUB_ASSET_EXTENSIONS.has(ext)) {
      findings.push({
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: `Unsupported GitHub release asset extension "${ext || "(none)"}" at ${fullPath}. Expected .zip, .xpi, .apk, or .ipa.`,
        artifactPath: configuredPath,
      });
      assets.push({
        configuredPath,
        resolvedPath: fullPath,
        byteLength: stats.size,
        extension: ext || null,
        ok: false,
      });
      continue;
    }

    const bytes = readFileSync(fullPath);
    if (!hasPkZipSignature(bytes)) {
      findings.push({
        severity: "error",
        code: "INVALID_ARTIFACT",
        message: `GitHub release asset at ${fullPath} is not a valid ZIP-based package (.zip, .xpi, .apk, .ipa).`,
        artifactPath: configuredPath,
      });
      assets.push({
        configuredPath,
        resolvedPath: fullPath,
        byteLength: stats.size,
        extension: ext,
        ok: false,
      });
      continue;
    }

    assets.push({
      configuredPath,
      resolvedPath: fullPath,
      byteLength: stats.size,
      extension: ext,
      ok: true,
    });
  }

  const firstError = findings.find((finding) => finding.severity === "error");
  if (firstError !== undefined) {
    return {
      ok: false,
      checked: true,
      errorCode: firstError.code,
      actionRequired: "agent",
      nextStep:
        "Build the release package(s) or fix stores.github.artifactPath in agent-fastlane.config.json.",
      assets,
      findings,
      warnings,
    };
  }

  return {
    ok: true,
    checked: true,
    errorCode: null,
    actionRequired: "none",
    nextStep: null,
    assets,
    findings,
    warnings,
  };
}
