import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScreenshotStep, ScreenshotTransportMode } from "../config/schema.js";
import type { ResolvedScreenshotViewport } from "./presets.js";

export type ActiveScreenshotTransport = "cdp" | "playwright" | "agent-browser";

export interface CaptureScenarioRequest {
  readonly url: string;
  readonly viewport: ResolvedScreenshotViewport;
  readonly fullPage: boolean;
  readonly waitForSelector?: string | undefined;
  readonly delayMs?: number | undefined;
  readonly steps?: readonly ScreenshotStep[] | undefined;
  readonly outputPath: string;
}

export interface ScreenshotTransport {
  readonly mode: ActiveScreenshotTransport;
  resolveExtensionBaseUrl(extensionDir: string): Promise<string | null>;
  capture(request: CaptureScenarioRequest): Promise<Buffer>;
  close(): Promise<void>;
}

export interface CdpTargetInfo {
  readonly id: string;
  readonly type: string;
  readonly url: string;
  readonly webSocketDebuggerUrl?: string;
}

export interface CdpClient {
  send<TResult = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult>;
  close(): Promise<void>;
}

export interface TransportRuntimeDeps {
  readonly fetchJson: <T>(url: string) => Promise<T>;
  readonly connectCdp: (wsUrl: string) => Promise<CdpClient>;
  readonly commandExists: (command: string) => boolean;
  readonly spawnChrome: (args: readonly string[]) => {
    readonly pid: number | undefined;
    readonly kill: () => void;
  };
  readonly runAgentBrowser: (args: readonly string[]) => {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly readFileBuffer: (path: string) => Buffer;
  readonly makeTempDir: (prefix: string) => string;
  readonly removeDir: (path: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly loadPlaywright: () => Promise<PlaywrightLike | null>;
}

export interface PlaywrightPageLike {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(
    url: string,
    options?: { waitUntil?: "load" | "networkidle"; timeout?: number },
  ): Promise<void>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<void>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  screenshot(options: { fullPage?: boolean; type?: "png" }): Promise<Buffer>;
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  serviceWorkers(): ReadonlyArray<{ url(): string }>;
  close(): Promise<void>;
}

export interface PlaywrightLike {
  chromium: {
    connectOverCDP(endpointUrl: string): Promise<{
      contexts(): PlaywrightContextLike[];
      newContext(options?: Record<string, unknown>): Promise<PlaywrightContextLike>;
      close(): Promise<void>;
    }>;
    launch(options?: Record<string, unknown>): Promise<{
      newContext(options?: Record<string, unknown>): Promise<PlaywrightContextLike>;
      close(): Promise<void>;
    }>;
    launchPersistentContext(
      userDataDir: string,
      options?: Record<string, unknown>,
    ): Promise<PlaywrightContextLike>;
  };
}

interface CdpResponsePayload {
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message?: string };
}

async function defaultFetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return (await response.json()) as T;
}

async function defaultConnectCdp(wsUrl: string): Promise<CdpClient> {
  const socket = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
    };
    const cleanup = (): void => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
  });

  let nextId = 1;
  const pending = new Map<
    number,
    {
      readonly resolve: (value: Record<string, unknown>) => void;
      readonly reject: (reason: Error) => void;
    }
  >();

  socket.addEventListener("message", (event) => {
    try {
      const text = typeof event.data === "string" ? event.data : String(event.data);
      const payload = JSON.parse(text) as CdpResponsePayload;
      if (typeof payload.id !== "number") {
        return;
      }
      const handler = pending.get(payload.id);
      if (!handler) {
        return;
      }
      pending.delete(payload.id);
      if (payload.error) {
        handler.reject(new Error(payload.error.message ?? "CDP command failed"));
      } else {
        handler.resolve(payload.result ?? {});
      }
    } catch {
      // Ignore malformed CDP events.
    }
  });

  return {
    send<TResult = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<TResult> {
      const id = nextId;
      nextId += 1;
      return new Promise<TResult>((resolve, reject) => {
        pending.set(id, {
          resolve: (value) => resolve(value as TResult),
          reject,
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async close(): Promise<void> {
      for (const handler of pending.values()) {
        handler.reject(new Error("CDP connection closed"));
      }
      pending.clear();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    },
  };
}

function defaultCommandExists(command: string): boolean {
  const result = spawnSync("which", [command], { stdio: "ignore" });
  return result.status === 0;
}

function defaultSpawnChrome(args: readonly string[]): {
  readonly pid: number | undefined;
  readonly kill: () => void;
} {
  const chromeBin = resolveChromeBinary(defaultCommandExists);
  if (chromeBin === null) {
    throw new Error("Chrome/Chromium binary not found on PATH.");
  }
  const child: ChildProcess = spawn(chromeBin, [...args], {
    stdio: "ignore",
    detached: false,
  });
  return {
    pid: child.pid,
    kill: () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited process.
      }
    },
  };
}

async function defaultLoadPlaywright(): Promise<PlaywrightLike | null> {
  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      const dynamicImport = new Function("name", "return import(name)") as (
        name: string,
      ) => Promise<PlaywrightLike>;
      const mod = await dynamicImport(pkg);
      if (mod && typeof mod.chromium?.launch === "function") {
        return mod;
      }
    } catch {
      // Optional dependency not installed.
    }
  }
  return null;
}

export function createDefaultTransportDeps(): TransportRuntimeDeps {
  return {
    fetchJson: defaultFetchJson,
    connectCdp: defaultConnectCdp,
    commandExists: defaultCommandExists,
    spawnChrome: defaultSpawnChrome,
    runAgentBrowser: (args) => {
      const result = spawnSync("agent-browser", [...args], { encoding: "utf8" });
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
    readFileBuffer: (path) => readFileSync(path),
    makeTempDir: (prefix) => mkdtempSync(join(tmpdir(), prefix)),
    removeDir: (path) => rmSync(path, { recursive: true, force: true }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    loadPlaywright: defaultLoadPlaywright,
  };
}

export function resolveChromeBinary(commandExists: (command: string) => boolean): string | null {
  for (const candidate of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    if (commandExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractExtensionBaseUrl(targets: readonly CdpTargetInfo[]): string | null {
  for (const target of targets) {
    const match = /^(chrome-extension:\/\/[a-p]{32})\b/i.exec(target.url);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

async function waitForCdpTargets(
  cdpPort: number,
  deps: TransportRuntimeDeps,
  attempts = 20,
): Promise<readonly CdpTargetInfo[]> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await deps.fetchJson<CdpTargetInfo[]>(`http://127.0.0.1:${cdpPort}/json/list`);
    } catch (error) {
      lastError = error;
      await deps.sleep(150);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`CDP endpoint on port ${cdpPort} did not become ready.`);
}

async function runCdpWaitForSelector(
  client: CdpClient,
  selector: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const serializedSelector = JSON.stringify(selector);
  while (Date.now() <= deadline) {
    const evalResult = await client.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
      expression: `Boolean(document.querySelector(${serializedSelector}))`,
      returnByValue: true,
    });
    if (evalResult.result?.value === true) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for selector "${selector}".`);
}

async function runCdpSteps(client: CdpClient, steps: readonly ScreenshotStep[]): Promise<void> {
  for (const step of steps) {
    if (step.action === "wait") {
      await new Promise((resolve) => setTimeout(resolve, step.ms));
      continue;
    }
    if (step.action === "waitForSelector") {
      await runCdpWaitForSelector(client, step.selector, step.timeoutMs);
      continue;
    }
    const serializedSelector = JSON.stringify(step.selector);
    if (step.action === "click") {
      const result = await client.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
        expression: `(() => {
          const el = document.querySelector(${serializedSelector});
          if (!el) return false;
          el.click();
          return true;
        })()`,
        returnByValue: true,
      });
      if (result.result?.value !== true) {
        throw new Error(`Element not found for click: "${step.selector}".`);
      }
      continue;
    }
    const serializedText = JSON.stringify(step.text);
    const typeResult = await client.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
      expression: `(() => {
        const el = document.querySelector(${serializedSelector});
        if (!el) return false;
        if ("value" in el) {
          el.value = ${serializedText};
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return true;
      })()`,
      returnByValue: true,
    });
    if (typeResult.result?.value !== true) {
      throw new Error(`Element not found for type: "${step.selector}".`);
    }
  }
}

export async function createCdpScreenshotTransport(options: {
  readonly cdpPort?: number | undefined;
  readonly extensionDir?: string | undefined;
  readonly deps: TransportRuntimeDeps;
}): Promise<ScreenshotTransport> {
  const { deps } = options;
  const externalPort = options.cdpPort;
  const activePort = externalPort ?? 9333;
  let tempProfileDir: string | null = null;
  let chromeProcess: { readonly kill: () => void } | null = null;

  if (externalPort === undefined) {
    tempProfileDir = deps.makeTempDir("agent-fastlane-shots-");
    const chromeArgs = [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${activePort}`,
      `--user-data-dir=${tempProfileDir}`,
    ];
    if (options.extensionDir !== undefined) {
      chromeArgs.push(
        `--disable-extensions-except=${options.extensionDir}`,
        `--load-extension=${options.extensionDir}`,
      );
    }
    chromeArgs.push("about:blank");
    chromeProcess = deps.spawnChrome(chromeArgs);
  }

  const targets = await waitForCdpTargets(activePort, deps);
  const pageTarget =
    targets.find((t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string") ??
    targets.find((t) => typeof t.webSocketDebuggerUrl === "string");

  if (!pageTarget?.webSocketDebuggerUrl) {
    chromeProcess?.kill();
    if (tempProfileDir !== null) {
      deps.removeDir(tempProfileDir);
    }
    throw new Error(`No debuggable CDP page target found on port ${activePort}.`);
  }

  const client = await deps.connectCdp(pageTarget.webSocketDebuggerUrl);
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  return {
    mode: "cdp",
    async resolveExtensionBaseUrl(): Promise<string | null> {
      const latestTargets = await waitForCdpTargets(activePort, deps, 5);
      return extractExtensionBaseUrl(latestTargets);
    },
    async capture(request: CaptureScenarioRequest): Promise<Buffer> {
      await client.send("Emulation.setDeviceMetricsOverride", {
        width: request.viewport.width,
        height: request.viewport.height,
        deviceScaleFactor: request.viewport.deviceScaleFactor,
        mobile: false,
      });
      await client.send("Page.navigate", { url: request.url });
      await deps.sleep(300);

      if (request.waitForSelector !== undefined) {
        await runCdpWaitForSelector(client, request.waitForSelector);
      }
      if (request.steps !== undefined && request.steps.length > 0) {
        await runCdpSteps(client, request.steps);
      }
      if (request.delayMs !== undefined && request.delayMs > 0) {
        await deps.sleep(request.delayMs);
      }

      const screenshotResult = await client.send<{ data?: string }>("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: request.fullPage,
      });
      if (typeof screenshotResult.data !== "string" || screenshotResult.data.length === 0) {
        throw new Error(`CDP Page.captureScreenshot returned empty payload for ${request.url}`);
      }
      return Buffer.from(screenshotResult.data, "base64");
    },
    async close(): Promise<void> {
      await client.close();
      chromeProcess?.kill();
      if (tempProfileDir !== null) {
        deps.removeDir(tempProfileDir);
      }
    },
  };
}

export async function createPlaywrightScreenshotTransport(options: {
  readonly cdpPort?: number | undefined;
  readonly extensionDir?: string | undefined;
  readonly deps: TransportRuntimeDeps;
}): Promise<ScreenshotTransport> {
  const { deps } = options;
  const playwright = await deps.loadPlaywright();
  if (playwright === null) {
    throw new Error(
      "Playwright is not installed. Install `playwright` or `playwright-core`, or use `--transport cdp`.",
    );
  }

  let tempProfileDir: string | null = null;
  let browserToClose: { close(): Promise<void> } | null = null;
  let context: PlaywrightContextLike;

  if (options.cdpPort !== undefined) {
    const browser = await playwright.chromium.connectOverCDP(`http://127.0.0.1:${options.cdpPort}`);
    browserToClose = browser;
    const existing = browser.contexts()[0];
    context = existing ?? (await browser.newContext());
  } else if (options.extensionDir !== undefined) {
    tempProfileDir = deps.makeTempDir("agent-fastlane-pw-");
    context = await playwright.chromium.launchPersistentContext(tempProfileDir, {
      headless: true,
      args: [
        `--disable-extensions-except=${options.extensionDir}`,
        `--load-extension=${options.extensionDir}`,
      ],
    });
  } else {
    const browser = await playwright.chromium.launch({ headless: true });
    browserToClose = browser;
    context = await browser.newContext();
  }

  return {
    mode: "playwright",
    async resolveExtensionBaseUrl(): Promise<string | null> {
      for (const worker of context.serviceWorkers()) {
        const match = /^(chrome-extension:\/\/[a-p]{32})\b/i.exec(worker.url());
        if (match?.[1]) {
          return match[1];
        }
      }
      return null;
    },
    async capture(request: CaptureScenarioRequest): Promise<Buffer> {
      const page = await context.newPage();
      try {
        await page.setViewportSize({
          width: request.viewport.width,
          height: request.viewport.height,
        });
        await page.goto(request.url, { waitUntil: "networkidle", timeout: 15_000 });
        if (request.waitForSelector !== undefined) {
          await page.waitForSelector(request.waitForSelector, { timeout: 10_000 });
        }
        if (request.steps !== undefined) {
          for (const step of request.steps) {
            if (step.action === "wait") {
              await deps.sleep(step.ms);
            } else if (step.action === "waitForSelector") {
              await page.waitForSelector(step.selector, {
                timeout: step.timeoutMs ?? 10_000,
              });
            } else if (step.action === "click") {
              await page.click(step.selector, { timeout: 10_000 });
            } else {
              await page.fill(step.selector, step.text, { timeout: 10_000 });
            }
          }
        }
        if (request.delayMs !== undefined && request.delayMs > 0) {
          await deps.sleep(request.delayMs);
        }
        return await page.screenshot({ fullPage: request.fullPage, type: "png" });
      } finally {
        await page.close();
      }
    },
    async close(): Promise<void> {
      await context.close();
      if (browserToClose !== null) {
        await browserToClose.close();
      }
      if (tempProfileDir !== null) {
        deps.removeDir(tempProfileDir);
      }
    },
  };
}

export function createAgentBrowserScreenshotTransport(options: {
  readonly cdpPort?: number | undefined;
  readonly deps: TransportRuntimeDeps;
}): ScreenshotTransport {
  const { deps } = options;
  if (!deps.commandExists("agent-browser")) {
    throw new Error(
      "`agent-browser` binary not found on PATH. Install agent-browser or use `--transport cdp`.",
    );
  }
  const cdpArgs = options.cdpPort !== undefined ? ["--cdp", String(options.cdpPort)] : [];

  const execStep = (args: readonly string[]): void => {
    const result = deps.runAgentBrowser([...cdpArgs, ...args]);
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `agent-browser failed: ${args.join(" ")}`);
    }
  };

  return {
    mode: "agent-browser",
    async resolveExtensionBaseUrl(): Promise<string | null> {
      if (options.cdpPort === undefined) {
        return null;
      }
      try {
        const targets = await deps.fetchJson<CdpTargetInfo[]>(
          `http://127.0.0.1:${options.cdpPort}/json/list`,
        );
        return extractExtensionBaseUrl(targets);
      } catch {
        return null;
      }
    },
    async capture(request: CaptureScenarioRequest): Promise<Buffer> {
      execStep([
        "set",
        "viewport",
        String(request.viewport.width),
        String(request.viewport.height),
      ]);
      execStep(["open", request.url]);
      if (request.waitForSelector !== undefined) {
        execStep(["wait", request.waitForSelector]);
      }
      if (request.steps !== undefined) {
        for (const step of request.steps) {
          if (step.action === "wait") {
            execStep(["wait", String(step.ms)]);
          } else if (step.action === "waitForSelector") {
            execStep(["wait", step.selector]);
          } else if (step.action === "click") {
            execStep(["click", step.selector]);
          } else {
            execStep(["fill", step.selector, step.text]);
          }
        }
      }
      if (request.delayMs !== undefined && request.delayMs > 0) {
        await deps.sleep(request.delayMs);
      }
      const screenshotArgs = ["screenshot", request.outputPath];
      if (request.fullPage) {
        screenshotArgs.push("--full");
      }
      execStep(screenshotArgs);
      return deps.readFileBuffer(request.outputPath);
    },
    async close(): Promise<void> {
      // Managed externally or ephemeral per invocation.
    },
  };
}

export async function createScreenshotTransport(options: {
  readonly mode: ScreenshotTransportMode;
  readonly cdpPort?: number | undefined;
  readonly extensionDir?: string | undefined;
  readonly deps: TransportRuntimeDeps;
}): Promise<ScreenshotTransport> {
  if (options.mode === "playwright") {
    return createPlaywrightScreenshotTransport(options);
  }
  if (options.mode === "agent-browser") {
    return createAgentBrowserScreenshotTransport(options);
  }
  if (options.mode === "cdp") {
    return createCdpScreenshotTransport(options);
  }

  // mode === "auto": prefer Playwright if installed and no explicit CDP port is forced, otherwise CDP.
  const playwright = await options.deps.loadPlaywright();
  if (playwright !== null) {
    return createPlaywrightScreenshotTransport(options);
  }
  if (resolveChromeBinary(options.deps.commandExists) !== null || options.cdpPort !== undefined) {
    return createCdpScreenshotTransport(options);
  }
  if (options.deps.commandExists("agent-browser")) {
    return createAgentBrowserScreenshotTransport(options);
  }
  throw new Error(
    "No screenshot transport available. Install Chrome/Chromium for CDP, `playwright`, or `agent-browser`.",
  );
}
