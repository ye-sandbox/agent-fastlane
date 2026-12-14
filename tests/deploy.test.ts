import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { CWS_DEVELOPER_DASHBOARD_URL, DEFAULT_CONFIG_FILENAME } from "../src/config/index.js";
import { runDeploy } from "../src/deploy/index.js";
import { CliEnvelopeSchema, formatEnvelopeJson } from "../src/envelope.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-deploy-test-"));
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
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localChunks.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function writeDeployFixture(
  dir: string,
  options: {
    readonly chromeExtensionId?: string;
    readonly firefoxAddonId?: string;
    readonly manifestOverrides?: Record<string, unknown>;
  } = {},
): void {
  mkdirSync(join(dir, "dist", "icons"), { recursive: true });
  writeFileSync(join(dir, "dist", "icons", "icon-16.png"), "png", "utf8");
  writeFileSync(join(dir, "dist", "icons", "icon-48.png"), "png", "utf8");
  writeFileSync(join(dir, "dist", "icons", "icon-128.png"), "png", "utf8");

  const manifest = {
    manifest_version: 3,
    name: "Zircon Test Extension",
    version: "1.2.3",
    description: "Hermetic deploy fixture",
    icons: {
      "16": "icons/icon-16.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    },
    ...(options.manifestOverrides ?? {}),
  };

  writeFileSync(join(dir, "dist", "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(
    join(dir, "dist", "chrome.zip"),
    buildStoredZipBuffer([{ name: "manifest.json", content: JSON.stringify(manifest) }]),
  );
  writeFileSync(
    join(dir, "dist", "firefox.zip"),
    buildStoredZipBuffer([{ name: "manifest.json", content: JSON.stringify(manifest) }]),
  );
  writeFileSync(
    join(dir, "dist", "source-code.zip"),
    buildStoredZipBuffer([
      { name: "package.json", content: '{"name":"zircon"}' },
      { name: "src/index.ts", content: "export const ok = true;" },
    ]),
  );

  const config = {
    schemaVersion: 1,
    name: "zircon-test",
    framework: "wxt",
    packageManager: "pnpm",
    qualityGates: {},
    stores: {
      chrome: {
        enabled: true,
        artifactPath: "dist/chrome.zip",
        manifestPath: "dist/manifest.json",
        publisherId: "pub-123",
        ...(options.chromeExtensionId !== undefined
          ? { extensionId: options.chromeExtensionId }
          : {}),
        publishTarget: "default",
      },
      firefox: {
        enabled: true,
        artifactPath: "dist/firefox.zip",
        manifestPath: "dist/manifest.json",
        ...(options.firefoxAddonId !== undefined ? { addonId: options.firefoxAddonId } : {}),
        channel: "listed",
        requiresSourceArchive: true,
        sourceArchivePath: "dist/source-code.zip",
      },
    },
  };

  writeFileSync(join(dir, DEFAULT_CONFIG_FILENAME), JSON.stringify(config, null, 2), "utf8");
}

function createFullEnv(): Record<string, string> {
  return {
    CWS_PUBLISHER_ID: "pub-123",
    CWS_EXTENSION_ID: "ext-abc",
    CWS_CLIENT_ID: "client-id-123",
    CWS_CLIENT_SECRET: "super-secret-cws-client-secret",
    CWS_REFRESH_TOKEN: "super-secret-cws-refresh-token",
    AMO_API_KEY: "user:999:111",
    AMO_API_SECRET: "super-secret-amo-jwt-signing-key",
    AMO_ADDON_ID: "zircon@ye-sandbox.dev",
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runDeploy", () => {
  it("runs --dry-run --publish across chrome and firefox with zero network calls and scrubbed secrets", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const envelope = await runDeploy({
      cwd: dir,
      store: "all",
      dryRun: true,
      publish: true,
      env: createFullEnv(),
      releaseNotes: "Added offline sync",
      approvalNotes: "Run pnpm build to reproduce dist/",
      channel: "unlisted",
      deployPercentage: 25,
    });

    const validated = CliEnvelopeSchema.parse(envelope);
    expect(validated.ok).toBe(true);
    expect(validated.command).toBe("deploy");
    expect(validated.store).toBe("all");
    expect(validated.stage).toBe("publish");
    expect(validated.status).toBe("DRY_RUN_OK");
    expect(validated.actionRequired).toBe("none");
    expect(validated.errorCode).toBeNull();

    const stores = validated.details.stores as Record<string, Record<string, unknown>>;
    expect(stores.chrome).toMatchObject({
      ok: true,
      store: "chrome",
      status: "DRY_RUN_OK",
      publish: {
        dryRun: true,
        publishType: "STAGED_PUBLISH",
        requestPreview: {
          body: {
            publishType: "STAGED_PUBLISH",
            deployInfos: [{ deployPercentage: 25 }],
          },
        },
      },
    });
    expect(stores.firefox).toMatchObject({
      ok: true,
      store: "firefox",
      status: "DRY_RUN_OK",
      publish: {
        dryRun: true,
        channel: "unlisted",
        hasSourceArchive: true,
        approvalNotesIncluded: true,
        releaseNotes: { "en-US": "Added offline sync" },
      },
    });

    const serialized = formatEnvelopeJson(validated);
    expect(serialized).not.toContain("super-secret-cws-client-secret");
    expect(serialized).not.toContain("super-secret-cws-refresh-token");
    expect(serialized).not.toContain("super-secret-amo-jwt-signing-key");
  });

  it("uploads without publishing when --publish is false", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const mockAgent = getMockAgent();
    const oauthPool = mockAgent.get("https://oauth2.googleapis.com");
    oauthPool
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.secret-access-token", expires_in: 3600 });

    const cwsPool = mockAgent.get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({ path: "/upload/v2/publishers/pub-123/items/ext-abc:upload", method: "POST" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        crxVersion: "1.2.3",
        uploadState: "SUCCEEDED",
      });

    const envelope = await runDeploy({
      cwd: dir,
      store: "chrome",
      dryRun: false,
      publish: false,
      env: createFullEnv(),
      sleep: async () => {},
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.stage).toBe("upload");
    expect(envelope.status).toBe("UPLOADED");
    const stores = envelope.details.stores as Record<string, Record<string, unknown>>;
    expect(stores.chrome?.publish).toBeUndefined();
    expect(formatEnvelopeJson(envelope)).not.toContain("ya29.secret-access-token");
  });

  it("executes full --publish across Chrome Web Store and Firefox AMO via MockAgent", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const mockAgent = getMockAgent();
    const oauthPool = mockAgent.get("https://oauth2.googleapis.com");
    oauthPool
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.publish-access-token", expires_in: 3600 });

    const cwsPool = mockAgent.get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({ path: "/upload/v2/publishers/pub-123/items/ext-abc:upload", method: "POST" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        crxVersion: "1.2.3",
        uploadState: "SUCCEEDED",
      });
    cwsPool
      .intercept({ path: "/v2/publishers/pub-123/items/ext-abc:publish", method: "POST" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        state: "PENDING_REVIEW",
      });

    const amoPool = mockAgent.get("https://addons.mozilla.org");
    amoPool.intercept({ path: "/api/v5/addons/upload/", method: "POST" }).reply(201, {
      uuid: "upload-uuid-1",
      channel: "listed",
      processed: true,
      valid: true,
      version: "1.2.3",
      validation: { errors: 0, warnings: 0, notices: 0, success: true, messages: [] },
    });
    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/",
        method: "POST",
      })
      .reply(201, {
        id: 42,
        version: "1.2.3",
        channel: "listed",
        file: { id: 99, status: "unreviewed" },
        edit_url: "https://addons.mozilla.org/developers/addon/zircon/versions/42",
      });
    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/42/",
        method: "PATCH",
      })
      .reply(200, {
        id: 42,
        version: "1.2.3",
        channel: "listed",
        release_notes: { "en-US": "Initial store release" },
        file: { id: 99, status: "unreviewed" },
        edit_url: "https://addons.mozilla.org/developers/addon/zircon/versions/42",
      });

    const envelope = await runDeploy({
      cwd: dir,
      store: "all",
      dryRun: false,
      publish: true,
      env: createFullEnv(),
      releaseNotes: "Initial store release",
      approvalNotes: "Built with pnpm build",
      deployPercentage: 50,
      sleep: async () => {},
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.stage).toBe("publish");
    expect(envelope.status).toBe("PENDING_REVIEW");
    expect(envelope.actionRequired).toBe("none");
    expect(formatEnvelopeJson(envelope)).not.toContain("ya29.publish-access-token");
  });

  it("fails fast with MISSING_FIRST_LISTING, actionRequired=agent, and details.browserFallback when Chrome extensionId is missing", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir);

    const envWithoutExtensionId = {
      CWS_PUBLISHER_ID: "pub-123",
      CWS_CLIENT_ID: "client-id-123",
      CWS_CLIENT_SECRET: "secret",
      CWS_REFRESH_TOKEN: "refresh",
    };

    const envelope = await runDeploy({
      cwd: dir,
      store: "chrome",
      dryRun: true,
      publish: false,
      env: envWithoutExtensionId,
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.stage).toBe("preflight");
    expect(envelope.errorCode).toBe("MISSING_FIRST_LISTING");
    expect(envelope.actionRequired).toBe("agent");
    expect(envelope.nextStep).toContain("agent-browser");
    expect(envelope.details.browserFallback).toEqual({
      artifactPath: join(dir, "dist", "chrome.zip"),
      manifestPath: join(dir, "dist", "manifest.json"),
      dashboardUrl: CWS_DEVELOPER_DASHBOARD_URL,
      privacyPolicyUrl: null,
      targetEnvKey: "CWS_EXTENSION_ID",
    });
  });

  it("resolves glob artifactPath in details.browserFallback when Chrome extensionId is missing", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir);
    mkdirSync(join(dir, ".output"), { recursive: true });
    writeFileSync(
      join(dir, ".output", "zircon-1.2.3-chrome.zip"),
      readFileSync(join(dir, "dist", "chrome.zip")),
    );

    const configPath = join(dir, DEFAULT_CONFIG_FILENAME);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      privacyPolicyUrl?: string;
      stores: { chrome: { artifactPath: string } };
    };
    config.privacyPolicyUrl = "https://privacy.ye-sandbox.dev/policy";
    config.stores.chrome.artifactPath = ".output/*-chrome.zip";
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");

    getMockAgent()
      .get("https://privacy.ye-sandbox.dev")
      .intercept({ path: "/policy", method: "HEAD" })
      .reply(200, "");

    const envelope = await runDeploy({
      cwd: dir,
      store: "chrome",
      dryRun: true,
      publish: false,
      env: {},
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.errorCode).toBe("MISSING_FIRST_LISTING");
    expect(envelope.actionRequired).toBe("agent");
    expect(envelope.details.browserFallback).toEqual({
      artifactPath: join(dir, ".output", "zircon-1.2.3-chrome.zip"),
      manifestPath: join(dir, "dist", "manifest.json"),
      dashboardUrl: CWS_DEVELOPER_DASHBOARD_URL,
      privacyPolicyUrl: "https://privacy.ye-sandbox.dev/policy",
      targetEnvKey: "CWS_EXTENSION_ID",
    });
  });

  it("fails fast with MISSING_CREDENTIALS when Firefox AMO credentials are missing", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, { firefoxAddonId: "zircon@ye-sandbox.dev" });

    const envelope = await runDeploy({
      cwd: dir,
      store: "firefox",
      dryRun: true,
      publish: false,
      env: {},
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.stage).toBe("config");
    expect(envelope.errorCode).toBe("MISSING_CREDENTIALS");
    expect(envelope.actionRequired).toBe("human");
  });

  it("blocks deploy at preflight stage on manifest violation without making HTTP calls", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      manifestOverrides: { manifest_version: 2 },
    });

    const envelope = await runDeploy({
      cwd: dir,
      store: "chrome",
      dryRun: false,
      publish: true,
      env: createFullEnv(),
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.stage).toBe("preflight");
    expect(envelope.errorCode).toBe("POLICY_VIOLATION");
  });

  it("reports PARTIAL_FAILURE when one store succeeds and another store fails", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const mockAgent = getMockAgent();
    const oauthPool = mockAgent.get("https://oauth2.googleapis.com");
    oauthPool
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.ok-token", expires_in: 3600 });

    const cwsPool = mockAgent.get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({ path: "/upload/v2/publishers/pub-123/items/ext-abc:upload", method: "POST" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        crxVersion: "1.2.3",
        uploadState: "SUCCEEDED",
      });

    const amoPool = mockAgent.get("https://addons.mozilla.org");
    amoPool
      .intercept({ path: "/api/v5/addons/upload/", method: "POST" })
      .reply(401, { detail: "Invalid JWT signature" });

    const envelope = await runDeploy({
      cwd: dir,
      store: "all",
      dryRun: false,
      publish: false,
      env: createFullEnv(),
      sleep: async () => {},
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.status).toBe("PARTIAL_FAILURE");
    expect(envelope.errorCode).toBe("AUTH_FAILED");
    expect(envelope.actionRequired).toBe("human");
    const stores = envelope.details.stores as Record<string, Record<string, unknown>>;
    expect(stores.chrome?.ok).toBe(true);
    expect(stores.firefox?.ok).toBe(false);
  });

  it("emits a single-line JSON envelope via runCli deploy --dry-run --json", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });
    writeFileSync(
      join(dir, ".env"),
      [
        "CWS_PUBLISHER_ID=pub-123",
        "CWS_EXTENSION_ID=ext-abc",
        "CWS_CLIENT_ID=client-id-123",
        "CWS_CLIENT_SECRET=dotenv-secret-cws",
        "CWS_REFRESH_TOKEN=dotenv-refresh-cws",
      ].join("\n"),
      "utf8",
    );

    const buf = createBufferIo();
    const exitCode = await runCli(
      ["deploy", "--stores", "chrome", "--dry-run", "--json"],
      buf.io,
      "0.1.0",
      dir,
    );

    expect(exitCode).toBe(0);
    expect(buf.getStderr()).toBe("");
    const lines = buf.getStdout().trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = CliEnvelopeSchema.parse(JSON.parse(lines[0] ?? ""));
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("DRY_RUN_OK");
    expect(buf.getStdout()).not.toContain("dotenv-secret-cws");
  });

  it("resolves glob artifactPath patterns like .output/*-chrome.zip and rejects ambiguous matches", async () => {
    const dir = makeTempDir();
    writeDeployFixture(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const configPath = join(dir, DEFAULT_CONFIG_FILENAME);
    const configWithGlobs = {
      schemaVersion: 1,
      name: "zircon-glob-test",
      framework: "wxt",
      packageManager: "pnpm",
      qualityGates: {},
      stores: {
        chrome: {
          enabled: true,
          artifactPath: "dist/*chrome*.zip",
          manifestPath: "dist/manifest.json",
          publisherId: "pub-123",
          extensionId: "ext-abc",
          publishTarget: "default",
        },
        firefox: {
          enabled: true,
          artifactPath: "dist/*firefox*.zip",
          manifestPath: "dist/manifest.json",
          addonId: "zircon@ye-sandbox.dev",
          channel: "listed",
          requiresSourceArchive: true,
          sourceArchivePath: "dist/source-code.zip",
        },
      },
    };
    writeFileSync(configPath, JSON.stringify(configWithGlobs, null, 2), "utf8");

    const okEnvelope = await runDeploy({
      cwd: dir,
      store: "all",
      dryRun: true,
      publish: false,
      env: createFullEnv(),
    });
    expect(okEnvelope.ok).toBe(true);
    expect(okEnvelope.status).toBe("DRY_RUN_OK");

    writeFileSync(join(dir, "dist", "extra-chrome.zip"), Buffer.from("PK\x05\x06"));
    const ambiguousEnvelope = await runDeploy({
      cwd: dir,
      store: "chrome",
      dryRun: true,
      publish: false,
      env: createFullEnv(),
    });
    expect(ambiguousEnvelope.ok).toBe(false);
    expect(ambiguousEnvelope.errorCode).toBe("AMBIGUOUS_ARTIFACT");
    expect(ambiguousEnvelope.actionRequired).toBe("agent");
  });

  it("runs --dry-run --publish and live --publish across play and apple stores with scrubbed secrets", async () => {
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
        name: "mobile-app",
        framework: "mobile",
        packageManager: "pnpm",
        privacyPolicyUrl: "https://privacy.ye-sandbox.dev/mobile",
        stores: {
          play: {
            artifactPath: "build/*.aab",
            packageName: "com.example.mobile",
            track: "internal",
          },
          apple: {
            artifactPath: "build/*.ipa",
            bundleId: "com.example.mobile",
            appId: "6730009999",
            distribution: "testflight",
          },
        },
      }),
      "utf8",
    );

    const { privateKey: rsaPrivateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const saJson = JSON.stringify({
      type: "service_account",
      private_key: rsaPrivateKey,
      client_email: "play@afl-test.iam.gserviceaccount.com",
    });

    const { privateKey: ecPrivateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const mobileEnv = {
      PLAY_SERVICE_ACCOUNT_JSON: saJson,
      ASC_KEY_ID: "KEY1234567",
      ASC_ISSUER_ID: "issuer-uuid",
      ASC_PRIVATE_KEY: ecPrivateKey,
    };

    const mockAgent = getMockAgent();
    mockAgent
      .get("https://privacy.ye-sandbox.dev")
      .intercept({ path: "/mobile", method: "HEAD" })
      .reply(200, "");

    const dryEnvelope = await runDeploy({
      cwd: dir,
      store: "play,apple",
      dryRun: true,
      publish: true,
      env: mobileEnv,
      track: "production",
      deployPercentage: 25,
      versionName: "1.5.0",
      buildNumber: "150",
      releaseNotes: "Mobile release notes",
    });

    expect(dryEnvelope.ok).toBe(true);
    expect(dryEnvelope.status).toBe("DRY_RUN_OK");
    expect(dryEnvelope.store).toBe("play,apple");
    const dryStores = dryEnvelope.details.stores as Record<string, Record<string, unknown>>;
    expect(dryStores.play?.publish).toMatchObject({
      track: "production",
      releaseStatus: "inProgress",
      userFraction: 0.25,
    });
    expect(dryStores.apple?.publish).toMatchObject({
      distribution: "testflight",
      versionName: "1.5.0",
    });

    const dryJson = formatEnvelopeJson(dryEnvelope);
    expect(dryJson).not.toContain(rsaPrivateKey.slice(30, 60));
    expect(dryJson).not.toContain(ecPrivateKey.slice(30, 60));

    // Live deploy via MockAgent
    mockAgent
      .get("https://privacy.ye-sandbox.dev")
      .intercept({ path: "/mobile", method: "HEAD" })
      .reply(200, "");
    mockAgent
      .get("https://oauth2.googleapis.com")
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.mobile-play-token", expires_in: 3600 });

    const playPool = mockAgent.get("https://androidpublisher.googleapis.com");
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.mobile/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-mob-1" });
    playPool
      .intercept({
        path: "/upload/androidpublisher/v3/applications/com.example.mobile/edits/edit-mob-1/bundles?uploadType=media",
        method: "POST",
      })
      .reply(200, { versionCode: 150 });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.mobile/edits/edit-mob-1/tracks/production",
        method: "PUT",
      })
      .reply(200, { track: "production" });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.mobile/edits/edit-mob-1:commit",
        method: "POST",
      })
      .reply(200, { id: "edit-mob-1" });

    const ascPool = mockAgent.get("https://api.appstoreconnect.apple.com");
    ascPool.intercept({ path: "/v1/buildUploads", method: "POST" }).reply(201, {
      data: { id: "bu-mob-1", attributes: { state: { state: "AWAITING_UPLOAD" } } },
    });
    ascPool.intercept({ path: "/v1/buildUploadFiles", method: "POST" }).reply(201, {
      data: {
        id: "buf-mob-1",
        attributes: {
          uploadOperations: [
            {
              method: "PUT",
              url: "https://storage.apple.example/mob-part-1",
              offset: 0,
              length: 512,
            },
          ],
        },
      },
    });
    mockAgent
      .get("https://storage.apple.example")
      .intercept({ path: "/mob-part-1", method: "PUT" })
      .reply(200, "");
    ascPool
      .intercept({ path: "/v1/buildUploadFiles/buf-mob-1", method: "PATCH" })
      .reply(200, { data: { id: "buf-mob-1", attributes: { uploaded: true } } });
    ascPool.intercept({ path: "/v1/buildUploads/bu-mob-1", method: "GET" }).reply(200, {
      data: {
        id: "bu-mob-1",
        attributes: { state: { state: "COMPLETE" } },
        relationships: { build: { data: { type: "builds", id: "build-mob-1" } } },
      },
    });
    ascPool
      .intercept({ path: "/v1/builds/build-mob-1/betaBuildLocalizations", method: "GET" })
      .reply(200, { data: [] });
    ascPool
      .intercept({ path: "/v1/betaBuildLocalizations", method: "POST" })
      .reply(201, { data: { id: "bbl-mob-1" } });

    const liveEnvelope = await runDeploy({
      cwd: dir,
      store: "play,apple",
      dryRun: false,
      publish: true,
      env: mobileEnv,
      track: "production",
      deployPercentage: 25,
      versionName: "1.5.0",
      buildNumber: "150",
      releaseNotes: "Mobile release notes",
      sleep: async () => {},
    });

    expect(liveEnvelope.ok).toBe(true);
    expect(liveEnvelope.stage).toBe("publish");
    const liveStores = liveEnvelope.details.stores as Record<string, Record<string, unknown>>;
    expect(liveStores.play?.status).toBe("IN_PROGRESS");
    expect(liveStores.apple?.status).toBe("TESTFLIGHT_DISTRIBUTED");
    expect(formatEnvelopeJson(liveEnvelope)).not.toContain("ya29.mobile-play-token");
  });
});
