import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../config/load.js";
import type {
  AgentFastlaneConfig,
  ScreenshotPreset,
  ScreenshotScenario,
  ScreenshotTransportMode,
  ScreenshotViewport,
} from "../config/schema.js";
import { type CliEnvelope, createEnvelope, type StoreScope, scrubString } from "../envelope.js";
import {
  DEFAULT_SCREENSHOT_OUTPUT_DIR,
  type ResolvedScreenshotViewport,
  resolveScreenshotViewport,
  sanitizeScenarioFilename,
} from "./presets.js";
import {
  createDefaultTransportDeps,
  createScreenshotTransport,
  type ScreenshotTransport,
  type TransportRuntimeDeps,
} from "./transport.js";

export interface ScreenshotAsset {
  readonly name: string;
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly preset: ScreenshotPreset | "custom";
  readonly url: string;
  readonly bytes: number;
}

export interface ScreenshotFailure {
  readonly name: string;
  readonly url: string;
  readonly errorCode: string;
  readonly message: string;
}

export interface PlannedScreenshotAsset {
  readonly name: string;
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly preset: ScreenshotPreset | "custom";
  readonly url: string;
}

export interface ScreenshotRunnerDeps {
  readonly existsSync: (path: string) => boolean;
  readonly mkdirSync: (path: string) => void;
  readonly writeFileBuffer: (path: string, data: Buffer) => void;
  readonly createTransport: (options: {
    readonly mode: ScreenshotTransportMode;
    readonly cdpPort?: number | undefined;
    readonly extensionDir?: string | undefined;
    readonly deps: TransportRuntimeDeps;
  }) => Promise<ScreenshotTransport>;
  readonly transportDeps: TransportRuntimeDeps;
}

export interface RunScreenshotsOptions {
  readonly cwd?: string;
  readonly store?: StoreScope;
  readonly configPath?: string;
  readonly dryRun?: boolean;
  readonly url?: string;
  readonly outputDir?: string;
  readonly preset?: ScreenshotPreset;
  readonly viewport?: ScreenshotViewport;
  readonly cdpPort?: number;
  readonly transport?: ScreenshotTransportMode;
  readonly deps?: Partial<ScreenshotRunnerDeps>;
}

function createDefaultRunnerDeps(): ScreenshotRunnerDeps {
  return {
    existsSync,
    mkdirSync: (path) => {
      mkdirSync(path, { recursive: true });
    },
    writeFileBuffer: (path, data) => writeFileSync(path, data),
    createTransport: createScreenshotTransport,
    transportDeps: createDefaultTransportDeps(),
  };
}

function resolveExtensionDir(
  cwd: string,
  config: AgentFastlaneConfig | null,
  existsFn: (path: string) => boolean,
): string | undefined {
  if (config?.screenshots?.extensionDir !== undefined) {
    return resolve(cwd, config.screenshots.extensionDir);
  }
  const manifestPath = config?.stores.chrome?.manifestPath ?? config?.stores.firefox?.manifestPath;
  if (manifestPath !== undefined) {
    return dirname(resolve(cwd, manifestPath));
  }
  const fallbackDist = resolve(cwd, "dist");
  return existsFn(fallbackDist) ? fallbackDist : undefined;
}

function createScreenshotError(
  store: StoreScope,
  errorCode: string,
  message: string,
  nextStep: string,
): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "screenshots",
    store,
    stage: "screenshots",
    status: "FAILED",
    actionRequired: "agent",
    errorCode,
    nextStep,
    details: { message },
  });
}

export async function runScreenshots(options: RunScreenshotsOptions = {}): Promise<CliEnvelope> {
  const cwd = options.cwd ?? process.cwd();
  const store = options.store ?? "all";
  const dryRun = options.dryRun ?? false;
  const transportMode = options.transport ?? "auto";
  const defaultDeps = createDefaultRunnerDeps();
  const deps: ScreenshotRunnerDeps = {
    ...defaultDeps,
    ...(options.deps ?? {}),
    transportDeps: {
      ...defaultDeps.transportDeps,
      ...(options.deps?.transportDeps ?? {}),
    },
  };

  let config: AgentFastlaneConfig | null = null;
  if (options.configPath !== undefined || options.url === undefined) {
    const configResult = loadConfig({
      cwd,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    });
    if (configResult.ok) {
      config = configResult.config;
    } else if (options.url === undefined) {
      return createScreenshotError(
        store,
        configResult.errorCode,
        configResult.message,
        configResult.nextStep,
      );
    }
  }

  const scenarios: readonly ScreenshotScenario[] =
    options.url !== undefined
      ? [
          {
            name: "preview",
            url: options.url,
            fullPage: false,
          },
        ]
      : (config?.screenshots?.scenarios ?? []);

  if (scenarios.length === 0) {
    return createScreenshotError(
      store,
      "MISSING_SCREENSHOT_SCENARIOS",
      "No screenshot scenarios configured in agent-fastlane.config.json and no --url provided.",
      "Add a `screenshots.scenarios` array to agent-fastlane.config.json or pass `--url <url>`.",
    );
  }

  const rawOutputDir =
    options.outputDir ?? config?.screenshots?.outputDir ?? DEFAULT_SCREENSHOT_OUTPUT_DIR;
  const outputDir = resolve(cwd, rawOutputDir);
  const defaultViewport: ResolvedScreenshotViewport = resolveScreenshotViewport({
    cliViewport: options.viewport,
    cliPreset: options.preset,
    configViewport: config?.screenshots?.viewport,
    configPreset: config?.screenshots?.preset,
  });

  const needsExtension = scenarios.some((scenario) => scenario.extensionPath !== undefined);
  const extensionDir = needsExtension
    ? resolveExtensionDir(cwd, config, deps.existsSync)
    : undefined;

  if (needsExtension && extensionDir === undefined && options.cdpPort === undefined) {
    return createScreenshotError(
      store,
      "EXTENSION_DIR_NOT_FOUND",
      "Scenario uses `extensionPath`, but no extension build directory could be resolved.",
      "Set `screenshots.extensionDir` in agent-fastlane.config.json or run the extension build first.",
    );
  }

  const plannedAssets: PlannedScreenshotAsset[] = scenarios.map((scenario) => {
    const viewport = resolveScreenshotViewport({
      cliViewport: options.viewport,
      cliPreset: options.preset,
      scenarioViewport: scenario.viewport,
      scenarioPreset: scenario.preset,
      configViewport: config?.screenshots?.viewport,
      configPreset: config?.screenshots?.preset,
    });
    const filename = sanitizeScenarioFilename(scenario.name);
    const targetUrl =
      scenario.url ?? `chrome-extension://<extension-id>/${scenario.extensionPath ?? ""}`;
    return {
      name: scenario.name,
      path: join(outputDir, filename),
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      preset: viewport.preset,
      url: targetUrl,
    };
  });

  if (dryRun) {
    return createEnvelope({
      ok: true,
      command: "screenshots",
      store,
      stage: "screenshots",
      status: "DRY_RUN_OK",
      actionRequired: "none",
      errorCode: null,
      nextStep: "Run `afl screenshots --json` without --dry-run to capture PNG assets.",
      details: {
        dryRun: true,
        outputDir,
        transport: transportMode,
        defaultViewport,
        ...(extensionDir !== undefined ? { extensionDir } : {}),
        plannedAssets,
        assets: [],
        failures: [],
        capturedAt: new Date().toISOString(),
      },
    });
  }

  let transport: ScreenshotTransport;
  try {
    transport = await deps.createTransport({
      mode: transportMode,
      cdpPort: options.cdpPort,
      extensionDir,
      deps: deps.transportDeps,
    });
  } catch (error) {
    const message = error instanceof Error ? scrubString(error.message) : "Transport init failed.";
    return createScreenshotError(
      store,
      "SCREENSHOT_TRANSPORT_ERROR",
      message,
      "Ensure Chrome/Chromium, Playwright, or `agent-browser` is available (or pass `--cdp-port`).",
    );
  }

  const assets: ScreenshotAsset[] = [];
  const failures: ScreenshotFailure[] = [];

  try {
    deps.mkdirSync(outputDir);

    let extensionBaseUrl: string | null = null;
    if (needsExtension) {
      extensionBaseUrl = await transport.resolveExtensionBaseUrl(extensionDir ?? "");
    }

    for (let i = 0; i < scenarios.length; i += 1) {
      const scenario = scenarios[i];
      const planned = plannedAssets[i];
      if (!scenario || !planned) {
        continue;
      }

      let resolvedUrl = scenario.url;
      if (resolvedUrl === undefined && scenario.extensionPath !== undefined) {
        if (extensionBaseUrl === null) {
          failures.push({
            name: scenario.name,
            url: planned.url,
            errorCode: "EXTENSION_ID_UNRESOLVED",
            message: `Could not resolve chrome-extension:// ID for "${scenario.extensionPath}".`,
          });
          continue;
        }
        const cleanPath = scenario.extensionPath.replace(/^\/+/, "");
        resolvedUrl = `${extensionBaseUrl}/${cleanPath}`;
      }

      if (resolvedUrl === undefined) {
        failures.push({
          name: scenario.name,
          url: planned.url,
          errorCode: "INVALID_SCENARIO_URL",
          message: `Scenario "${scenario.name}" has no target URL.`,
        });
        continue;
      }

      try {
        const buffer = await transport.capture({
          url: resolvedUrl,
          viewport: {
            width: planned.width,
            height: planned.height,
            deviceScaleFactor: planned.deviceScaleFactor,
            preset: planned.preset,
          },
          fullPage: scenario.fullPage,
          waitForSelector: scenario.waitForSelector,
          delayMs: scenario.delayMs,
          steps: scenario.steps,
          outputPath: planned.path,
        });
        deps.writeFileBuffer(planned.path, buffer);
        assets.push({
          name: scenario.name,
          path: planned.path,
          width: planned.width,
          height: planned.height,
          deviceScaleFactor: planned.deviceScaleFactor,
          preset: planned.preset,
          url: resolvedUrl,
          bytes: buffer.byteLength,
        });
      } catch (error) {
        const message =
          error instanceof Error ? scrubString(error.message) : "Screenshot capture failed.";
        failures.push({
          name: scenario.name,
          url: resolvedUrl,
          errorCode: "SCENARIO_CAPTURE_FAILED",
          message,
        });
      }
    }
  } finally {
    await transport.close();
  }

  const capturedAt = new Date().toISOString();
  if (failures.length === 0) {
    return createEnvelope({
      ok: true,
      command: "screenshots",
      store,
      stage: "screenshots",
      status: "CAPTURED",
      actionRequired: "none",
      errorCode: null,
      nextStep: null,
      details: {
        dryRun: false,
        outputDir,
        transport: transport.mode,
        defaultViewport,
        assets,
        failures,
        capturedAt,
      },
    });
  }

  const partial = assets.length > 0;
  return createEnvelope({
    ok: false,
    command: "screenshots",
    store,
    stage: "screenshots",
    status: partial ? "PARTIAL" : "FAILED",
    actionRequired: "agent",
    errorCode: partial ? "SCREENSHOT_PARTIAL_FAILURE" : "SCREENSHOT_CAPTURE_FAILED",
    nextStep: "Inspect `details.failures` and verify target URLs, selectors, or extension paths.",
    details: {
      dryRun: false,
      outputDir,
      transport: transport.mode,
      defaultViewport,
      assets,
      failures,
      capturedAt,
    },
  });
}
