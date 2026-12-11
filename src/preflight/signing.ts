import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ValidatedEnv } from "../config/env.js";
import type { ActionRequired } from "../envelope.js";
import type { TargetStore } from "./manifest.js";

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".gradle",
  ".next",
  ".nuxt",
  ".output",
  ".wxt",
]);
const MAX_SCAN_DEPTH = 4;

export interface SigningCredentialCheck {
  readonly envKey: string;
  readonly path: string;
  readonly exists: boolean;
  readonly isFile: boolean;
  readonly permissionsMode: string | null;
  readonly permissionsSafe: boolean;
  readonly insideRepo: boolean;
  readonly gitIgnored: boolean | null;
  readonly sha256Fingerprint?: string | null;
}

export interface SigningAuditFinding {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly envKey?: string;
  readonly message: string;
  readonly path?: string;
}

export interface SigningAuditResult {
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string | null;
  readonly credentials: readonly SigningCredentialCheck[];
  readonly discoveredUploadCerts: readonly string[];
  readonly discoveredKeystores: readonly string[];
  readonly findings: readonly SigningAuditFinding[];
  readonly warnings: readonly string[];
}

export interface SigningAuditDeps {
  readonly platform?: NodeJS.Platform;
  readonly existsSync?: (path: string) => boolean;
  readonly statSync?: (path: string) => { isFile: () => boolean; mode: number };
  readonly isInsideGitRepo?: (cwd: string) => boolean;
  readonly isGitIgnored?: (cwd: string, filePath: string) => boolean;
  readonly readCertSha256?: (certPath: string) => string | null;
  readonly scanProjectFiles?: (cwd: string) => {
    readonly uploadCerts: readonly string[];
    readonly keystores: readonly string[];
  };
}

function defaultIsInsideGitRepo(cwd: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    stdio: "ignore",
  });
  return result.status === 0;
}

function defaultIsGitIgnored(cwd: string, filePath: string): boolean {
  const result = spawnSync("git", ["check-ignore", "-q", filePath], {
    cwd,
    stdio: "ignore",
  });
  return result.status === 0;
}

function defaultReadCertSha256(certPath: string): string | null {
  const result = spawnSync("keytool", ["-printcert", "-file", certPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0 || typeof result.stdout !== "string") {
    return null;
  }
  const match = result.stdout.match(/SHA256:\s*([0-9A-Fa-f:]+)/);
  return match?.[1] ?? null;
}

function defaultScanProjectFiles(cwd: string): {
  readonly uploadCerts: readonly string[];
  readonly keystores: readonly string[];
} {
  const uploadCerts: string[] = [];
  const keystores: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) {
      return;
    }
    let entries: readonly import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(entry.name)) {
          walk(join(dir, entry.name), depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const lower = entry.name.toLowerCase();
      const relPath = relative(cwd, join(dir, entry.name));
      if (lower.startsWith("upload_certificate") && lower.endsWith(".pem")) {
        uploadCerts.push(relPath);
      } else if (lower.endsWith(".jks") || lower.endsWith(".keystore")) {
        keystores.push(relPath);
      }
    }
  };

  walk(cwd, 0);
  return {
    uploadCerts: uploadCerts.sort(),
    keystores: keystores.sort(),
  };
}

function isInlineSecret(envKey: string, value: string): boolean {
  const trimmed = value.trim();
  if (envKey === "PLAY_SERVICE_ACCOUNT_JSON" || envKey === "CWS_SERVICE_ACCOUNT_JSON") {
    return trimmed.startsWith("{");
  }
  if (envKey === "ASC_PRIVATE_KEY") {
    return trimmed.includes("-----BEGIN");
  }
  return false;
}

function isPathInsideDir(dir: string, targetPath: string): boolean {
  const rel = relative(resolve(dir), resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

interface CredentialSpec {
  readonly envKey: keyof ValidatedEnv;
  readonly isPrivateSecret: boolean;
  readonly isCertificate: boolean;
}

const CREDENTIAL_SPECS: readonly CredentialSpec[] = [
  { envKey: "PLAY_SERVICE_ACCOUNT_JSON", isPrivateSecret: true, isCertificate: false },
  { envKey: "CWS_SERVICE_ACCOUNT_JSON", isPrivateSecret: true, isCertificate: false },
  { envKey: "ASC_PRIVATE_KEY", isPrivateSecret: true, isCertificate: false },
  { envKey: "PLAY_UPLOAD_KEYSTORE_PATH", isPrivateSecret: true, isCertificate: false },
  { envKey: "PLAY_UPLOAD_CERT_PATH", isPrivateSecret: false, isCertificate: true },
];

export function auditSigningAndCredentials(params: {
  readonly cwd: string;
  readonly env: ValidatedEnv;
  readonly targetStores: readonly TargetStore[];
  readonly deps?: SigningAuditDeps;
}): SigningAuditResult {
  const platform = params.deps?.platform ?? process.platform;
  const checkExists = params.deps?.existsSync ?? existsSync;
  const readStat = params.deps?.statSync ?? statSync;
  const checkGitRepo = params.deps?.isInsideGitRepo ?? defaultIsInsideGitRepo;
  const checkGitIgnored = params.deps?.isGitIgnored ?? defaultIsGitIgnored;
  const readCertSha256 = params.deps?.readCertSha256 ?? defaultReadCertSha256;
  const scanFiles = params.deps?.scanProjectFiles ?? defaultScanProjectFiles;

  const credentials: SigningCredentialCheck[] = [];
  const findings: SigningAuditFinding[] = [];
  const warnings: string[] = [];

  let inGitRepo: boolean | null = null;
  const getInGitRepo = (): boolean => {
    if (inGitRepo === null) {
      inGitRepo = checkGitRepo(params.cwd);
    }
    return inGitRepo;
  };

  for (const spec of CREDENTIAL_SPECS) {
    const rawValue = params.env[spec.envKey];
    if (rawValue === undefined || isInlineSecret(spec.envKey, rawValue)) {
      continue;
    }

    const resolvedPath = resolve(params.cwd, rawValue);
    const exists = checkExists(resolvedPath);
    if (!exists) {
      findings.push({
        severity: "error",
        code: "CREDENTIAL_FILE_NOT_FOUND",
        envKey: spec.envKey,
        path: resolvedPath,
        message: `${spec.envKey} points to "${resolvedPath}", which does not exist.`,
      });
      credentials.push({
        envKey: spec.envKey,
        path: resolvedPath,
        exists: false,
        isFile: false,
        permissionsMode: null,
        permissionsSafe: false,
        insideRepo: isPathInsideDir(params.cwd, resolvedPath),
        gitIgnored: null,
      });
      continue;
    }

    let isFile = false;
    let mode = 0;
    try {
      const st = readStat(resolvedPath);
      isFile = st.isFile();
      mode = st.mode & 0o777;
    } catch {
      isFile = false;
    }

    if (!isFile) {
      findings.push({
        severity: "error",
        code: "INVALID_CREDENTIAL_FILE",
        envKey: spec.envKey,
        path: resolvedPath,
        message: `${spec.envKey} path "${resolvedPath}" must be a regular file.`,
      });
      credentials.push({
        envKey: spec.envKey,
        path: resolvedPath,
        exists: true,
        isFile: false,
        permissionsMode: null,
        permissionsSafe: false,
        insideRepo: isPathInsideDir(params.cwd, resolvedPath),
        gitIgnored: null,
      });
      continue;
    }

    const permissionsMode = platform === "win32" ? null : `0${mode.toString(8).padStart(3, "0")}`;
    const permissionsSafe = !spec.isPrivateSecret || platform === "win32" || (mode & 0o077) === 0;

    if (!permissionsSafe) {
      const msg = `${spec.envKey} file "${resolvedPath}" has permissive mode ${permissionsMode ?? "unknown"}. Run \`chmod 600 "${resolvedPath}"\` to restrict access.`;
      findings.push({
        severity: "warning",
        code: "PERMISSIVE_CREDENTIAL_PERMISSIONS",
        envKey: spec.envKey,
        path: resolvedPath,
        message: msg,
      });
      warnings.push(msg);
    }

    const insideRepo = isPathInsideDir(params.cwd, resolvedPath);
    let gitIgnored: boolean | null = null;
    if (spec.isPrivateSecret && insideRepo && getInGitRepo()) {
      gitIgnored = checkGitIgnored(params.cwd, resolvedPath);
      if (!gitIgnored) {
        findings.push({
          severity: "error",
          code: "CREDENTIAL_NOT_GITIGNORED",
          envKey: spec.envKey,
          path: resolvedPath,
          message: `${spec.envKey} file "${resolvedPath}" is inside the Git repository and is not ignored by .gitignore.`,
        });
      }
    }

    const sha256Fingerprint = spec.isCertificate ? readCertSha256(resolvedPath) : undefined;
    credentials.push({
      envKey: spec.envKey,
      path: resolvedPath,
      exists: true,
      isFile: true,
      permissionsMode,
      permissionsSafe,
      insideRepo,
      gitIgnored,
      ...(sha256Fingerprint !== undefined ? { sha256Fingerprint } : {}),
    });
  }

  let discoveredUploadCerts: readonly string[] = [];
  let discoveredKeystores: readonly string[] = [];

  if (params.targetStores.includes("play")) {
    const scanned = scanFiles(params.cwd);
    discoveredUploadCerts = scanned.uploadCerts;
    discoveredKeystores = scanned.keystores;

    if (params.env.PLAY_UPLOAD_CERT_PATH === undefined && discoveredUploadCerts.length > 1) {
      const msg = `Multiple upload certificate files detected (${discoveredUploadCerts.join(", ")}). Set PLAY_UPLOAD_CERT_PATH to disambiguate.`;
      findings.push({
        severity: "warning",
        code: "AMBIGUOUS_UPLOAD_CERTIFICATES",
        message: msg,
      });
      warnings.push(msg);
    }

    if (params.env.PLAY_UPLOAD_KEYSTORE_PATH === undefined && discoveredKeystores.length > 1) {
      const msg = `Multiple keystore files detected (${discoveredKeystores.join(", ")}). Set PLAY_UPLOAD_KEYSTORE_PATH to disambiguate.`;
      findings.push({
        severity: "warning",
        code: "AMBIGUOUS_KEYSTORES",
        message: msg,
      });
      warnings.push(msg);
    }
  }

  const firstError = findings.find((finding) => finding.severity === "error") ?? null;
  if (firstError !== null) {
    return {
      ok: false,
      errorCode: firstError.code,
      actionRequired: "human",
      nextStep: firstError.message,
      credentials,
      discoveredUploadCerts,
      discoveredKeystores,
      findings,
      warnings,
    };
  }

  return {
    ok: true,
    errorCode: null,
    actionRequired: "none",
    nextStep: null,
    credentials,
    discoveredUploadCerts,
    discoveredKeystores,
    findings,
    warnings,
  };
}
