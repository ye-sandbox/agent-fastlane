import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { CWS_DEVELOPER_DASHBOARD_URL, DEFAULT_CONFIG_FILENAME } from "../src/config/index.js";
import { CliEnvelopeSchema, formatEnvelopeJson } from "../src/envelope.js";
import { runStatus } from "../src/status/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-status-test-"));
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

function writeStatusConfig(
  dir: string,
  options: { readonly chromeExtensionId?: string; readonly firefoxAddonId?: string } = {},
): void {
  const config = {
    schemaVersion: 1,
    name: "zircon-status-test",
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

describe("runStatus", () => {
  it("queries Chrome :fetchStatus and Firefox AMO addon status into a unified --json envelope", async () => {
    const dir = makeTempDir();
    writeStatusConfig(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const mockAgent = getMockAgent();
    mockAgent
      .get("https://oauth2.googleapis.com")
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.status-token", expires_in: 3600 });

    mockAgent
      .get("https://chromewebstore.googleapis.com")
      .intercept({ path: "/v2/publishers/pub-123/items/ext-abc:fetchStatus", method: "GET" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        lastAsyncUploadState: "SUCCEEDED",
        publishedItemRevisionStatus: {
          state: "PUBLISHED",
          distributionChannels: [{ crxVersion: "1.2.3", deployPercentage: 100 }],
        },
      });

    mockAgent
      .get("https://addons.mozilla.org")
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(200, {
        id: 101,
        slug: "zircon",
        guid: "zircon@ye-sandbox.dev",
        status: "public",
        is_disabled: false,
        is_listed: true,
        current_version: {
          id: 500,
          version: "1.2.3",
          file: { id: 600, status: "public" },
        },
      });

    const envelope = await runStatus({
      cwd: dir,
      store: "all",
      env: createFullEnv(),
      sleep: async () => {},
    });

    const validated = CliEnvelopeSchema.parse(envelope);
    expect(validated.ok).toBe(true);
    expect(validated.command).toBe("status");
    expect(validated.stage).toBe("status");
    expect(validated.status).toBe("PUBLISHED");
    expect(validated.actionRequired).toBe("none");
    expect(formatEnvelopeJson(validated)).not.toContain("ya29.status-token");
  });

  it("returns MISSING_FIRST_LISTING with actionRequired=agent and details.browserFallback when Chrome extensionId is missing", async () => {
    const dir = makeTempDir();
    writeStatusConfig(dir);

    const envelope = await runStatus({
      cwd: dir,
      store: "chrome",
      env: {
        CWS_PUBLISHER_ID: "pub-123",
        CWS_CLIENT_ID: "client-id",
        CWS_CLIENT_SECRET: "secret",
        CWS_REFRESH_TOKEN: "refresh",
      },
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.stage).toBe("config");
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

  it("attaches details.browserFallback when CWS fetchStatus returns 404 MISSING_FIRST_LISTING", async () => {
    const dir = makeTempDir();
    writeStatusConfig(dir, { chromeExtensionId: "missing-ext-id" });

    const mockAgent = getMockAgent();
    mockAgent
      .get("https://oauth2.googleapis.com")
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.ok", expires_in: 3600 });

    mockAgent
      .get("https://chromewebstore.googleapis.com")
      .intercept({
        path: "/v2/publishers/pub-123/items/missing-ext-id:fetchStatus",
        method: "GET",
      })
      .reply(404, { error: { status: "NOT_FOUND", message: "Item not found" } });

    const envelope = await runStatus({
      cwd: dir,
      store: "chrome",
      env: {
        CWS_CLIENT_ID: "client-id",
        CWS_CLIENT_SECRET: "secret",
        CWS_REFRESH_TOKEN: "refresh",
      },
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.stage).toBe("status");
    expect(envelope.errorCode).toBe("MISSING_FIRST_LISTING");
    expect(envelope.actionRequired).toBe("agent");
    expect(envelope.details.browserFallback).toEqual({
      artifactPath: join(dir, "dist", "chrome.zip"),
      manifestPath: join(dir, "dist", "manifest.json"),
      dashboardUrl: CWS_DEVELOPER_DASHBOARD_URL,
      privacyPolicyUrl: null,
      targetEnvKey: "CWS_EXTENSION_ID",
    });
  });

  it("reports PARTIAL_FAILURE when one store status check succeeds and the other fails", async () => {
    const dir = makeTempDir();
    writeStatusConfig(dir, {
      chromeExtensionId: "ext-abc",
      firefoxAddonId: "zircon@ye-sandbox.dev",
    });

    const mockAgent = getMockAgent();
    mockAgent
      .get("https://oauth2.googleapis.com")
      .intercept({ path: "/token", method: "POST" })
      .reply(200, { access_token: "ya29.ok", expires_in: 3600 });

    mockAgent
      .get("https://chromewebstore.googleapis.com")
      .intercept({ path: "/v2/publishers/pub-123/items/ext-abc:fetchStatus", method: "GET" })
      .reply(200, {
        name: "publishers/pub-123/items/ext-abc",
        itemId: "ext-abc",
        submittedItemRevisionStatus: { state: "PENDING_REVIEW" },
      });

    mockAgent
      .get("https://addons.mozilla.org")
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(404, { detail: "Not found." });

    const envelope = await runStatus({
      cwd: dir,
      store: "all",
      env: createFullEnv(),
      sleep: async () => {},
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.status).toBe("PARTIAL_FAILURE");
    expect(envelope.errorCode).toBe("ADDON_NOT_FOUND");
    const stores = envelope.details.stores as Record<string, Record<string, unknown>>;
    expect(stores.chrome?.ok).toBe(true);
    expect(stores.firefox?.ok).toBe(false);
  });

  it("executes runCli status --stores firefox --json cleanly", async () => {
    const dir = makeTempDir();
    writeStatusConfig(dir, { firefoxAddonId: "zircon@ye-sandbox.dev" });
    writeFileSync(
      join(dir, ".env"),
      ["AMO_API_KEY=user:999:111", "AMO_API_SECRET=dotenv-amo-secret"].join("\n"),
      "utf8",
    );

    getMockAgent()
      .get("https://addons.mozilla.org")
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(200, {
        id: 101,
        slug: "zircon",
        guid: "zircon@ye-sandbox.dev",
        status: "nominated",
        is_disabled: false,
        is_listed: true,
        current_version: {
          id: 500,
          version: "1.2.3",
          file: { id: 600, status: "unreviewed" },
        },
      });

    const buf = createBufferIo();
    const exitCode = await runCli(
      ["status", "--stores", "firefox", "--json"],
      buf.io,
      "0.1.0",
      dir,
    );

    expect(exitCode).toBe(0);
    const parsed = CliEnvelopeSchema.parse(JSON.parse(buf.getStdout()));
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("PENDING_REVIEW");
    expect(buf.getStdout()).not.toContain("dotenv-amo-secret");
  });
});
