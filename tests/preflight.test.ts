import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { CWS_DEVELOPER_DASHBOARD_URL, DEFAULT_CONFIG_FILENAME } from "../src/config/index.js";
import { CliEnvelopeSchema } from "../src/envelope.js";
import {
  auditFirefoxSourceArchive,
  checkPrivacyPolicyUrl,
  listZipEntries,
  runPreflight,
  runQualityGates,
} from "../src/preflight/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-preflight-test-"));
  tempDirs.push(dir);
  return dir;
}

function createBufferIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (chunk: string) => stdout.push(chunk),
      stderr: (chunk: string) => stderr.push(chunk),
    },
    getStdout: () => stdout.join(""),
    getStderr: () => stderr.join(""),
  };
}

/**
 * Builds a minimal valid stored-method (STORE=0) ZIP archive buffer for testing.
 */
function buildStoredZipBuffer(
  entries: readonly { readonly name: string; readonly content: string }[],
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.content, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function writeValidExtensionFixture(
  dir: string,
  options: {
    readonly chromeExtensionId?: string;
    readonly privacyPolicyUrl?: string;
    readonly manifestOverrides?: Record<string, unknown>;
    readonly sourceEntries?: readonly { readonly name: string; readonly content: string }[];
  } = {},
): void {
  const iconsDir = join(dir, "dist", "icons");
  mkdirSync(iconsDir, { recursive: true });
  writeFileSync(join(iconsDir, "16.png"), "png16", "utf8");
  writeFileSync(join(iconsDir, "48.png"), "png48", "utf8");
  writeFileSync(join(iconsDir, "128.png"), "png128", "utf8");

  const manifest = {
    manifest_version: 3,
    name: "Zircon Test Extension",
    version: "1.2.3",
    icons: {
      "16": "icons/16.png",
      "48": "icons/48.png",
      "128": "icons/128.png",
    },
    permissions: ["storage"],
    browser_specific_settings: {
      gecko: {
        id: "zircon@ye-sandbox.dev",
      },
    },
    ...(options.manifestOverrides ?? {}),
  };

  writeFileSync(join(dir, "dist", "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  const sourceZipPath = join(dir, "dist", "source-code.zip");
  mkdirSync(dirname(sourceZipPath), { recursive: true });
  const zipEntries = options.sourceEntries ?? [
    { name: "package.json", content: '{"name":"zircon"}' },
    { name: "src/background.ts", content: "console.log('ok');" },
    { name: ".env.example", content: "AMO_API_KEY=" },
  ];
  writeFileSync(sourceZipPath, buildStoredZipBuffer(zipEntries));

  const config = {
    schemaVersion: 1,
    name: "zircon-extension",
    framework: "vite",
    packageManager: "pnpm",
    ...(options.privacyPolicyUrl !== undefined
      ? { privacyPolicyUrl: options.privacyPolicyUrl }
      : {}),
    qualityGates: {
      typecheck: "pnpm run typecheck",
      lint: "pnpm run lint",
      test: "pnpm run test",
      build: "pnpm run build",
    },
    stores: {
      chrome: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        ...(options.chromeExtensionId !== undefined
          ? { extensionId: options.chromeExtensionId }
          : {}),
        publishTarget: "default",
      },
      firefox: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        addonId: "zircon@ye-sandbox.dev",
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "dist/source-code.zip",
      },
    },
  };

  writeFileSync(join(dir, DEFAULT_CONFIG_FILENAME), JSON.stringify(config, null, 2), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("runQualityGates", () => {
  it("runs configured gates in canonical order and halts on first failure with scrubbed output", async () => {
    const executed: string[] = [];
    const summary = await runQualityGates({
      cwd: "/tmp",
      qualityGates: {
        typecheck: "pnpm run typecheck",
        lint: "pnpm run lint",
        test: "pnpm run test",
        build: "pnpm run build",
      },
      commandRunner: async ({ command }) => {
        executed.push(command);
        if (command === "pnpm run lint") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Lint failed near CWS_CLIENT_SECRET=super-secret-value",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
    });

    expect(executed).toEqual(["pnpm run typecheck", "pnpm run lint"]);
    expect(summary.ok).toBe(false);
    expect(summary.failedGate?.gate).toBe("lint");
    expect(summary.failedGate?.outputTail).not.toContain("super-secret-value");
    expect(summary.failedGate?.outputTail).toContain("[REDACTED]");
  });

  it("skips subprocess execution in --dry-run mode", async () => {
    let called = false;
    const summary = await runQualityGates({
      cwd: "/tmp",
      dryRun: true,
      qualityGates: { typecheck: "pnpm run typecheck", build: "pnpm run build" },
      commandRunner: async () => {
        called = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });

    expect(called).toBe(false);
    expect(summary.ok).toBe(true);
    expect(summary.results.every((step) => step.status === "skipped")).toBe(true);
  });
});

describe("auditFirefoxSourceArchive", () => {
  it("lists ZIP entries and passes on clean source archives", () => {
    const dir = makeTempDir();
    const zipBuffer = buildStoredZipBuffer([
      { name: "package.json", content: "{}" },
      { name: "src/index.ts", content: "export {};" },
      { name: ".env.example", content: "AMO_API_KEY=" },
    ]);
    expect(listZipEntries(zipBuffer).map((e) => e.path)).toEqual([
      "package.json",
      "src/index.ts",
      ".env.example",
    ]);

    const zipPath = join(dir, "source-code.zip");
    writeFileSync(zipPath, zipBuffer);

    const result = auditFirefoxSourceArchive({
      cwd: dir,
      firefoxConfig: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "source-code.zip",
      },
    });

    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(3);
    expect(result.violations).toEqual([]);
  });

  it("rejects node_modules, .env, private keys, .git, and build artifacts", () => {
    const dir = makeTempDir();
    const zipPath = join(dir, "source-code.zip");
    writeFileSync(
      zipPath,
      buildStoredZipBuffer([
        { name: "package.json", content: "{}" },
        { name: "node_modules/zod/index.js", content: "" },
        { name: ".env", content: "AMO_API_SECRET=xyz" },
        { name: "keys/signing.pem", content: "pem" },
        { name: ".git/HEAD", content: "ref: refs/heads/main" },
        { name: ".output/chrome-mv3/manifest.json", content: "{}" },
      ]),
    );

    const result = auditFirefoxSourceArchive({
      cwd: dir,
      firefoxConfig: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "source-code.zip",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("SOURCE_ARCHIVE_HYGIENE_ERROR");
    expect(result.violations.map((v) => v.rule)).toEqual([
      "node_modules",
      "env_file",
      "secret_key",
      "git_dir",
      "build_artifact",
    ]);
  });

  it("reports SOURCE_ARCHIVE_MISSING and SOURCE_ARCHIVE_INVALID cleanly", () => {
    const dir = makeTempDir();
    const missing = auditFirefoxSourceArchive({
      cwd: dir,
      firefoxConfig: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "missing.zip",
      },
    });
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe("SOURCE_ARCHIVE_MISSING");

    writeFileSync(join(dir, "corrupt.zip"), "not-a-zip");
    const corrupt = auditFirefoxSourceArchive({
      cwd: dir,
      firefoxConfig: {
        enabled: true,
        artifactPath: "dist",
        manifestPath: "dist/manifest.json",
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "corrupt.zip",
      },
    });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.errorCode).toBe("SOURCE_ARCHIVE_INVALID");
  });
});

describe("checkPrivacyPolicyUrl", () => {
  it("accepts HTTP 200 on HEAD and falls back to GET on 405", async () => {
    const pool = getMockAgent().get("https://privacy.ye-sandbox.dev");
    pool.intercept({ path: "/policy", method: "HEAD" }).reply(405, "");
    pool.intercept({ path: "/policy", method: "GET" }).reply(200, "<html>Privacy</html>");

    const result = await checkPrivacyPolicyUrl({
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/policy",
      sleep: async () => undefined,
    });

    expect(result).toEqual({
      ok: true,
      checked: true,
      url: "https://privacy.ye-sandbox.dev/policy",
      statusCode: 200,
      methodUsed: "GET",
      errorCode: null,
      message: null,
      warning: null,
    });
  });

  it("fails with PRIVACY_URL_UNREACHABLE on non-200 status", async () => {
    const pool = getMockAgent().get("https://privacy.ye-sandbox.dev");
    pool.intercept({ path: "/404", method: "HEAD" }).reply(404, "");

    const result = await checkPrivacyPolicyUrl({
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/404",
      sleep: async () => undefined,
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("PRIVACY_URL_UNREACHABLE");
    expect(result.statusCode).toBe(404);
  });
});

describe("runPreflight & CLI preflight wiring", () => {
  it("fails fast with MISSING_FIRST_LISTING, actionRequired: agent, and details.browserFallback when Chrome extensionId is missing", async () => {
    const dir = makeTempDir();
    writeValidExtensionFixture(dir, {
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/ok",
    });

    const pool = getMockAgent().get("https://privacy.ye-sandbox.dev");
    pool.intercept({ path: "/ok", method: "HEAD" }).reply(200, "");

    const envelope = await runPreflight({
      cwd: dir,
      store: "chrome",
      dryRun: true,
      env: {},
    });

    expect(envelope).toMatchObject({
      ok: false,
      command: "preflight",
      store: "chrome",
      stage: "preflight",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "MISSING_FIRST_LISTING",
    });
    expect(envelope.nextStep).toContain("agent-browser");
    expect(envelope.details.browserFallback).toEqual({
      artifactPath: join(realpathSync(dir), "dist"),
      manifestPath: join(realpathSync(dir), "dist", "manifest.json"),
      dashboardUrl: CWS_DEVELOPER_DASHBOARD_URL,
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/ok",
      targetEnvKey: "CWS_EXTENSION_ID",
    });
  });

  it("rejects Chrome MV2, missing icon files, and broad externally_connectable matches", async () => {
    const dir = makeTempDir();
    writeValidExtensionFixture(dir, {
      chromeExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      manifestOverrides: {
        manifest_version: 2,
        icons: { "16": "icons/16.png", "48": "icons/missing-48.png" },
        externally_connectable: { matches: ["https://*/*"] },
      },
    });

    const envelope = await runPreflight({
      cwd: dir,
      store: "chrome",
      dryRun: true,
      env: {},
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.errorCode).toBe("POLICY_VIOLATION");
    expect(envelope.actionRequired).toBe("agent");
  });

  it("passes full preflight in --dry-run and live gate mode and emits valid CLI --json envelope", async () => {
    const dir = makeTempDir();
    writeValidExtensionFixture(dir, {
      chromeExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/zircon",
      manifestOverrides: {
        host_permissions: ["<all_urls>"],
      },
    });

    const pool = getMockAgent().get("https://privacy.ye-sandbox.dev");
    pool.intercept({ path: "/zircon", method: "HEAD" }).reply(200, "");
    pool.intercept({ path: "/zircon", method: "HEAD" }).reply(200, "");

    const liveEnvelope = await runPreflight({
      cwd: dir,
      store: "all",
      dryRun: false,
      env: {},
      commandRunner: async () => ({
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        timedOut: false,
      }),
    });

    expect(liveEnvelope).toMatchObject({
      ok: true,
      command: "preflight",
      store: "all",
      stage: "preflight",
      status: "READY",
      actionRequired: "none",
      errorCode: null,
    });
    expect(Array.isArray(liveEnvelope.details.warnings)).toBe(true);
    expect((liveEnvelope.details.warnings as string[]).some((w) => w.includes("<all_urls>"))).toBe(
      true,
    );

    const buf = createBufferIo();
    const exitCode = await runCli(["preflight", "--dry-run", "--json"], buf.io, "0.1.0", dir);
    expect(exitCode).toBe(0);
    expect(buf.getStderr()).toBe("");

    const lines = buf.getStdout().trim().split("\n");
    expect(lines).toHaveLength(1);
    const cliEnvelope = CliEnvelopeSchema.parse(JSON.parse(lines[0] ?? ""));
    expect(cliEnvelope).toMatchObject({
      ok: true,
      command: "preflight",
      store: "all",
      stage: "preflight",
      status: "DRY_RUN_OK",
      actionRequired: "none",
      errorCode: null,
    });
  });

  it("validates Play Store (.aab) and Apple App Store (.ipa) mobile artifacts cleanly", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(
      join(dir, "build", "app-release.aab"),
      buildStoredZipBuffer([
        { name: "BundleConfig.pb", content: "bundle" },
        { name: "base/manifest/AndroidManifest.xml", content: "manifest" },
      ]),
    );
    writeFileSync(
      join(dir, "build", "MyApp.ipa"),
      buildStoredZipBuffer([
        { name: "Payload/MyApp.app/Info.plist", content: "<plist/>" },
        { name: "Payload/MyApp.app/MyApp", content: "bin" },
      ]),
    );
    writeFileSync(
      join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        name: "mobile-release",
        framework: "mobile",
        packageManager: "pnpm",
        privacyPolicyUrl: "https://privacy.ye-sandbox.dev/mobile",
        stores: {
          play: {
            artifactPath: "build/*.aab",
            packageName: "com.example.mobile",
          },
          apple: {
            artifactPath: "build/*.ipa",
            bundleId: "com.example.mobile",
          },
        },
      }),
      "utf8",
    );

    const pool = getMockAgent().get("https://privacy.ye-sandbox.dev");
    pool.intercept({ path: "/mobile", method: "HEAD" }).reply(200, "");

    const envelope = await runPreflight({
      cwd: dir,
      store: "play,apple",
      dryRun: true,
      env: {},
    });

    expect(envelope).toMatchObject({
      ok: true,
      command: "preflight",
      store: "play,apple",
      stage: "preflight",
      status: "DRY_RUN_OK",
      actionRequired: "none",
      errorCode: null,
    });
    expect(Array.isArray(envelope.details.mobileArtifacts)).toBe(true);
    expect((envelope.details.mobileArtifacts as unknown[]).length).toBe(2);
  });

  it("fails mobile preflight with INVALID_ARTIFACT when .aab or .ipa structure is invalid", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(
      join(dir, "build", "bad.ipa"),
      buildStoredZipBuffer([{ name: "README.txt", content: "not an ipa" }]),
    );
    writeFileSync(
      join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        name: "ios-bad",
        framework: "ios",
        packageManager: "pnpm",
        stores: {
          apple: {
            artifactPath: "build/bad.ipa",
            bundleId: "com.example.bad",
          },
        },
      }),
      "utf8",
    );

    const envelope = await runPreflight({
      cwd: dir,
      store: "apple",
      dryRun: true,
      env: {},
    });

    expect(envelope).toMatchObject({
      ok: false,
      command: "preflight",
      store: "apple",
      stage: "preflight",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "INVALID_ARTIFACT",
    });
  });
});
