import type { ScreenshotPreset, ScreenshotViewport } from "../config/schema.js";

export interface ResolvedScreenshotViewport {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly preset: ScreenshotPreset | "custom";
}

export const DEFAULT_SCREENSHOT_PRESET: ScreenshotPreset = "chrome-store";
export const DEFAULT_SCREENSHOT_OUTPUT_DIR = ".agent-fastlane/screenshots";

export const SCREENSHOT_PRESETS: Record<
  ScreenshotPreset,
  { readonly width: number; readonly height: number; readonly deviceScaleFactor: number }
> = {
  "chrome-store": { width: 1280, height: 800, deviceScaleFactor: 1 },
  "chrome-small": { width: 640, height: 400, deviceScaleFactor: 1 },
  "firefox-amo": { width: 1280, height: 800, deviceScaleFactor: 1 },
  "play-phone": { width: 1080, height: 1920, deviceScaleFactor: 1 },
  "apple-iphone-67": { width: 1290, height: 2796, deviceScaleFactor: 1 },
  "apple-ipad-13": { width: 2064, height: 2752, deviceScaleFactor: 1 },
};

export function parseViewportString(raw: string): ScreenshotViewport | null {
  const match = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(raw);
  if (!match) {
    return null;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height, deviceScaleFactor: 1 };
}

export function resolveScreenshotViewport(options: {
  readonly cliViewport?: ScreenshotViewport | undefined;
  readonly cliPreset?: ScreenshotPreset | undefined;
  readonly scenarioViewport?: ScreenshotViewport | undefined;
  readonly scenarioPreset?: ScreenshotPreset | undefined;
  readonly configViewport?: ScreenshotViewport | undefined;
  readonly configPreset?: ScreenshotPreset | undefined;
}): ResolvedScreenshotViewport {
  if (options.cliViewport !== undefined) {
    return { ...options.cliViewport, preset: "custom" };
  }
  if (options.cliPreset !== undefined) {
    return { ...SCREENSHOT_PRESETS[options.cliPreset], preset: options.cliPreset };
  }
  if (options.scenarioViewport !== undefined) {
    return { ...options.scenarioViewport, preset: "custom" };
  }
  if (options.scenarioPreset !== undefined) {
    return { ...SCREENSHOT_PRESETS[options.scenarioPreset], preset: options.scenarioPreset };
  }
  if (options.configViewport !== undefined) {
    return { ...options.configViewport, preset: "custom" };
  }
  const preset = options.configPreset ?? DEFAULT_SCREENSHOT_PRESET;
  return { ...SCREENSHOT_PRESETS[preset], preset };
}

export function sanitizeScenarioFilename(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = normalized.length > 0 ? normalized : "screenshot";
  return base.endsWith(".png") ? base : `${base}.png`;
}
