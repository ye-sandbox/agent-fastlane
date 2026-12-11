import { describe, expect, it } from "vitest";
import { loadValidatedEnv } from "../src/config/env.js";
import { auditSigningAndCredentials } from "../src/preflight/signing.js";

describe("signing and credential hygiene audit", () => {
  it("validates PLAY_UPLOAD_KEYSTORE_PATH and PLAY_UPLOAD_CERT_PATH in env", () => {
    const env = loadValidatedEnv({
      env: {
        PLAY_UPLOAD_KEYSTORE_PATH: ".agent/scratch/secrets/upload.jks",
        PLAY_UPLOAD_CERT_PATH: ".agent/scratch/secrets/upload_certificate.pem",
      },
    });

    expect(env.PLAY_UPLOAD_KEYSTORE_PATH).toBe(".agent/scratch/secrets/upload.jks");
    expect(env.PLAY_UPLOAD_CERT_PATH).toBe(".agent/scratch/secrets/upload_certificate.pem");
  });

  it("fails with CREDENTIAL_FILE_NOT_FOUND when a configured credential path is missing", () => {
    const env = loadValidatedEnv({
      env: {
        PLAY_UPLOAD_KEYSTORE_PATH: "secrets/missing.jks",
      },
    });

    const result = auditSigningAndCredentials({
      cwd: "/repo",
      env,
      targetStores: ["play"],
      deps: {
        existsSync: () => false,
        scanProjectFiles: () => ({ uploadCerts: [], keystores: [] }),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("CREDENTIAL_FILE_NOT_FOUND");
    expect(result.actionRequired).toBe("human");
  });

  it("fails with CREDENTIAL_NOT_GITIGNORED when a private keystore inside a git repo is not ignored", () => {
    const env = loadValidatedEnv({
      env: {
        PLAY_UPLOAD_KEYSTORE_PATH: "secrets/upload.jks",
      },
    });

    const result = auditSigningAndCredentials({
      cwd: "/repo",
      env,
      targetStores: ["play"],
      deps: {
        platform: "linux",
        existsSync: () => true,
        statSync: () => ({ isFile: () => true, mode: 0o100600 }),
        isInsideGitRepo: () => true,
        isGitIgnored: () => false,
        scanProjectFiles: () => ({ uploadCerts: [], keystores: ["secrets/upload.jks"] }),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("CREDENTIAL_NOT_GITIGNORED");
    expect(result.credentials[0]?.gitIgnored).toBe(false);
  });

  it("warns on permissive POSIX permissions (0644) and passes when gitignored", () => {
    const env = loadValidatedEnv({
      env: {
        PLAY_SERVICE_ACCOUNT_JSON: ".secrets/play-sa.json",
        PLAY_UPLOAD_CERT_PATH: ".secrets/upload_certificate.pem",
      },
    });

    const result = auditSigningAndCredentials({
      cwd: "/repo",
      env,
      targetStores: ["play"],
      deps: {
        platform: "linux",
        existsSync: () => true,
        statSync: () => ({ isFile: () => true, mode: 0o100644 }),
        isInsideGitRepo: () => true,
        isGitIgnored: () => true,
        readCertSha256: () => "AA:BB:CC:DD",
        scanProjectFiles: () => ({
          uploadCerts: [".secrets/upload_certificate.pem"],
          keystores: [],
        }),
      },
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("chmod 600");
    expect(result.credentials[1]?.sha256Fingerprint).toBe("AA:BB:CC:DD");
  });

  it("skips file checks for inline service account JSON and inline ASC private keys", () => {
    const env = loadValidatedEnv({
      env: {
        PLAY_SERVICE_ACCOUNT_JSON: '{"type":"service_account"}',
        ASC_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----",
      },
    });

    const result = auditSigningAndCredentials({
      cwd: "/repo",
      env,
      targetStores: ["play", "apple"],
      deps: {
        scanProjectFiles: () => ({ uploadCerts: [], keystores: [] }),
      },
    });

    expect(result.ok).toBe(true);
    expect(result.credentials).toHaveLength(0);
  });

  it("warns when multiple upload certificates or keystores exist without explicit env refs", () => {
    const env = loadValidatedEnv({ env: {} });

    const result = auditSigningAndCredentials({
      cwd: "/repo",
      env,
      targetStores: ["play"],
      deps: {
        scanProjectFiles: () => ({
          uploadCerts: [
            ".agent/scratch/secrets/upload_certificate.pem",
            "build/upload_certificate.pem",
          ],
          keystores: [".agent/scratch/secrets/a.jks", "android/b.keystore"],
        }),
      },
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain("PLAY_UPLOAD_CERT_PATH");
    expect(result.warnings[1]).toContain("PLAY_UPLOAD_KEYSTORE_PATH");
  });
});
