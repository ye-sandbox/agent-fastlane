import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliEnvelopeSchema } from "../src/envelope.js";
import {
  type CdpClient,
  type CdpTargetInfo,
  createAgentBrowserScreenshotTransport,
  createCdpScreenshotTransport,
  createDefaultTransportDeps,
  createPlaywrightScreenshotTransport,
  parseViewportString,
  resolveScreenshotViewport,
  runScreenshots,
  SCREENSHOT_PRESETS,
  type ScreenshotTransport,
  sanitizeScenarioFilename,
  type TransportRuntimeDeps,
} from "../src/screenshots/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-shots-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

describe("screenshot presets and helpers", () => {
  it("defaults to 1280x800 chrome-store preset and resolves store-specific presets", () => {
    expect(SCREENSHOT_PRESETS["chrome-store"]).toEqual({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
    });
    expect(resolveScreenshotViewport({})).toEqual({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      preset: "chrome-store",
    });
    expect(resolveScreenshotViewport({ cliPreset: "play-phone" })).toEqual({
      width: 1080,
      height: 1920,
      deviceScaleFactor: 1,
      preset: "play-phone",
    });
    expect(
      resolveScreenshotViewport({
        cliViewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
        cliPreset: "chrome-small",
      }),
    ).toEqual({
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      preset: "custom",
    });
  });

  it("parses WxH viewport strings and rejects invalid ones", () => {
    expect(parseViewportString("1280x800")).toEqual({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
    });
    expect(parseViewportString(" 640X400 ")).toEqual({
      width: 640,
      height: 400,
      deviceScaleFactor: 1,
    });
    expect(parseViewportString("0x800")).toBeNull();
    expect(parseViewportString("wide")).toBeNull();
  });

  it("sanitizes scenario names into safe .png filenames", () => {
    expect(sanitizeScenarioFilename("Popup Main View")).toBe("popup-main-view.png");
    expect(sanitizeScenarioFilename("options.png")).toBe("options.png");
    expect(sanitizeScenarioFilename("   ")).toBe("screenshot.png");
  });
});

describe("screenshot transports (mocked)", () => {
  it("drives CDP transport for extension resolution, viewport override, steps, and PNG capture", async () => {
    const sentCommands: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    let chromeKilled = false;
    let removedDir: string | null = null;
    let cdpClosed = false;

    const fakeClient: CdpClient = {
      async send<TResult = Record<string, unknown>>(
        method: string,
        params?: Record<string, unknown>,
      ): Promise<TResult> {
        sentCommands.push({ method, params });
        if (method === "Runtime.evaluate") {
          return { result: { value: true } } as TResult;
        }
        if (method === "Page.captureScreenshot") {
          return { data: PNG_BYTES.toString("base64") } as TResult;
        }
        return {} as TResult;
      },
      async close(): Promise<void> {
        cdpClosed = true;
      },
    };

    const targets: CdpTargetInfo[] = [
      {
        id: "page-1",
        type: "page",
        url: "about:blank",
        webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/1",
      },
      {
        id: "sw-1",
        type: "service_worker",
        url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js",
      },
    ];

    const deps: TransportRuntimeDeps = {
      ...createDefaultTransportDeps(),
      fetchJson: async <T>() => targets as T,
      connectCdp: async () => fakeClient,
      spawnChrome: () => ({
        pid: 4242,
        kill: () => {
          chromeKilled = true;
        },
      }),
      makeTempDir: () => "/tmp/afl-cdp-mock",
      removeDir: (dir) => {
        removedDir = dir;
      },
      sleep: async () => {},
    };

    const transport = await createCdpScreenshotTransport({
      extensionDir: "/repo/.output/chrome-mv3",
      deps,
    });

    const baseUrl = await transport.resolveExtensionBaseUrl("/repo/.output/chrome-mv3");
    expect(baseUrl).toBe("chrome-extension://abcdefghijklmnopabcdefghijklmnop");

    const png = await transport.capture({
      url: `${baseUrl}/popup.html`,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1, preset: "chrome-store" },
      fullPage: false,
      waitForSelector: "#app",
      steps: [
        { action: "click", selector: "#tab-settings" },
        { action: "type", selector: "#search", text: "zircon" },
      ],
      outputPath: "/tmp/out/popup.png",
    });

    expect(png.equals(PNG_BYTES)).toBe(true);
    expect(sentCommands.map((c) => c.method)).toContain("Emulation.setDeviceMetricsOverride");
    expect(sentCommands.map((c) => c.method)).toContain("Page.navigate");
    expect(sentCommands.map((c) => c.method)).toContain("Page.captureScreenshot");

    await transport.close();
    expect(cdpClosed).toBe(true);
    expect(chromeKilled).toBe(true);
    expect(removedDir).toBe("/tmp/afl-cdp-mock");
  });

  it("drives Playwright transport when playwright is available", async () => {
    const actions: string[] = [];
    const deps: TransportRuntimeDeps = {
      ...createDefaultTransportDeps(),
      makeTempDir: () => "/tmp/afl-pw-mock",
      removeDir: () => {
        actions.push("removeDir");
      },
      sleep: async () => {},
      loadPlaywright: async () => ({
        chromium: {
          connectOverCDP: async () => {
            throw new Error("unused");
          },
          launch: async () => {
            throw new Error("unused");
          },
          launchPersistentContext: async () => ({
            serviceWorkers: () => [
              { url: () => "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/bg.js" },
            ],
            newPage: async () => ({
              setViewportSize: async (size) => {
                actions.push(`viewport:${size.width}x${size.height}`);
              },
              goto: async (url) => {
                actions.push(`goto:${url}`);
              },
              waitForSelector: async (selector) => {
                actions.push(`wait:${selector}`);
              },
              click: async (selector) => {
                actions.push(`click:${selector}`);
              },
              fill: async (selector, value) => {
                actions.push(`fill:${selector}=${value}`);
              },
              screenshot: async () => PNG_BYTES,
              close: async () => {
                actions.push("page.close");
              },
            }),
            close: async () => {
              actions.push("context.close");
            },
          }),
        },
      }),
    };

    const transport = await createPlaywrightScreenshotTransport({
      extensionDir: "/repo/dist",
      deps,
    });
    expect(await transport.resolveExtensionBaseUrl("/repo/dist")).toBe(
      "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    const buf = await transport.capture({
      url: "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/popup.html",
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1, preset: "chrome-store" },
      fullPage: false,
      waitForSelector: "#ready",
      outputPath: "/tmp/popup.png",
    });
    expect(buf.equals(PNG_BYTES)).toBe(true);
    await transport.close();
    expect(actions).toEqual([
      "viewport:1280x800",
      "goto:chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/popup.html",
      "wait:#ready",
      "page.close",
      "context.close",
      "removeDir",
    ]);
  });

  it("drives agent-browser transport over CLI invocations", async () => {
    const calls: string[][] = [];
    const deps: TransportRuntimeDeps = {
      ...createDefaultTransportDeps(),
      commandExists: (cmd) => cmd === "agent-browser",
      runAgentBrowser: (args) => {
        calls.push([...args]);
        return { status: 0, stdout: "", stderr: "" };
      },
      readFileBuffer: () => PNG_BYTES,
      sleep: async () => {},
    };

    const transport = createAgentBrowserScreenshotTransport({ cdpPort: 9222, deps });
    const buf = await transport.capture({
      url: "https://example.com/preview",
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1, preset: "chrome-store" },
      fullPage: true,
      outputPath: "/tmp/preview.png",
    });
    expect(buf.equals(PNG_BYTES)).toBe(true);
    expect(calls).toEqual([
      ["--cdp", "9222", "set", "viewport", "1280", "800"],
      ["--cdp", "9222", "open", "https://example.com/preview"],
      ["--cdp", "9222", "screenshot", "/tmp/preview.png", "--full"],
    ]);
  });
});

describe("runScreenshots", () => {
  it("supports --dry-run with configured scenarios without launching a browser", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "agent-fastlane.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "zircon-extension",
        framework: "wxt",
        packageManager: "pnpm",
        stores: {
          chrome: {
            artifactPath: ".output/zircon-chrome.zip",
            manifestPath: ".output/chrome-mv3/manifest.json",
          },
        },
        screenshots: {
          outputDir: "store-assets/screenshots",
          scenarios: [
            { name: "popup-main", extensionPath: "popup.html" },
            { name: "landing-mobile", url: "https://example.com/demo", preset: "play-phone" },
          ],
        },
      }),
      "utf8",
    );

    let transportCreated = false;
    const envelope = await runScreenshots({
      cwd: dir,
      dryRun: true,
      deps: {
        createTransport: async () => {
          transportCreated = true;
          throw new Error("Should not create transport on dry-run");
        },
      },
    });

    expect(CliEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(transportCreated).toBe(false);
    expect(envelope.ok).toBe(true);
    expect(envelope.status).toBe("DRY_RUN_OK");
    expect(envelope.details.plannedAssets).toHaveLength(2);
    expect(
      (envelope.details.plannedAssets as Array<{ width: number; height: number }>)[0],
    ).toMatchObject({
      width: 1280,
      height: 800,
    });
    expect(
      (envelope.details.plannedAssets as Array<{ width: number; height: number }>)[1],
    ).toMatchObject({
      width: 1080,
      height: 1920,
    });
  });

  it("captures ad-hoc --url screenshot and writes PNG output", async () => {
    const dir = makeTempDir();
    const fakeTransport: ScreenshotTransport = {
      mode: "cdp",
      resolveExtensionBaseUrl: async () => null,
      capture: async () => PNG_BYTES,
      close: async () => {},
    };

    const envelope = await runScreenshots({
      cwd: dir,
      url: "https://example.com",
      outputDir: "shots",
      deps: {
        createTransport: async () => fakeTransport,
      },
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.status).toBe("CAPTURED");
    const assets = envelope.details.assets as Array<{
      path: string;
      width: number;
      height: number;
      bytes: number;
    }>;
    expect(assets).toHaveLength(1);
    expect(assets[0]?.width).toBe(1280);
    expect(assets[0]?.height).toBe(800);
    expect(assets[0]?.bytes).toBe(PNG_BYTES.byteLength);
    expect(readFileSync(join(dir, "shots", "preview.png")).equals(PNG_BYTES)).toBe(true);
  });

  it("reports PARTIAL failure when one scenario succeeds and another fails", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "agent-fastlane.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "demo-app",
        framework: "vite",
        packageManager: "pnpm",
        stores: {
          chrome: {
            artifactPath: "dist/chrome.zip",
            manifestPath: "dist/manifest.json",
          },
        },
        screenshots: {
          scenarios: [
            { name: "ok-shot", url: "https://example.com/ok" },
            { name: "bad-shot", url: "https://example.com/fail" },
          ],
        },
      }),
      "utf8",
    );

    const fakeTransport: ScreenshotTransport = {
      mode: "cdp",
      resolveExtensionBaseUrl: async () => null,
      capture: async (req) => {
        if (req.url.endsWith("/fail")) {
          throw new Error("Timed out waiting for selector #missing");
        }
        return PNG_BYTES;
      },
      close: async () => {},
    };

    const envelope = await runScreenshots({
      cwd: dir,
      deps: {
        createTransport: async () => fakeTransport,
      },
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.status).toBe("PARTIAL");
    expect(envelope.errorCode).toBe("SCREENSHOT_PARTIAL_FAILURE");
    expect(envelope.details.assets).toHaveLength(1);
    expect(envelope.details.failures).toHaveLength(1);
  });

  it("fails fast with MISSING_SCREENSHOT_SCENARIOS when config has no scenarios", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "agent-fastlane.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "demo-app",
        framework: "vite",
        packageManager: "pnpm",
        stores: {
          chrome: {
            artifactPath: "dist/chrome.zip",
            manifestPath: "dist/manifest.json",
          },
        },
      }),
      "utf8",
    );

    const envelope = await runScreenshots({ cwd: dir });
    expect(envelope.ok).toBe(false);
    expect(envelope.errorCode).toBe("MISSING_SCREENSHOT_SCENARIOS");
  });
});
