import { globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { TargetStore } from "../envelope.js";
import type { ChromeStoreConfig } from "./schema.js";

export const CWS_DEVELOPER_DASHBOARD_URL = "https://chrome.google.com/webstore/devconsole";
export const CWS_TARGET_ENV_KEY = "CWS_EXTENSION_ID" as const;

export const MISSING_FIRST_LISTING_NEXT_STEP =
  "Create the initial Chrome Web Store listing using agent-browser (see details.browserFallback) or manually in the Chrome Developer Dashboard, then set CWS_EXTENSION_ID in .env (or stores.chrome.extensionId in agent-fastlane.config.json).";

export interface BrowserFallbackContext {
  readonly artifactPath: string | null;
  readonly manifestPath: string | null;
  readonly dashboardUrl: string;
  readonly privacyPolicyUrl: string | null;
  readonly targetEnvKey: typeof CWS_TARGET_ENV_KEY;
}

const GLOB_PATTERN_CHARS = /[*?[\]{}]/;

export type ResolvedArtifactPath =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly errorCode: "AMBIGUOUS_ARTIFACT" | "ARTIFACT_NOT_FOUND";
      readonly message: string;
      readonly nextStep: string;
      readonly matches: readonly string[];
    };

/** Resolves an artifact path, expanding glob patterns such as `.output/*-chrome.zip`. */
export function resolveArtifactPath(
  cwd: string,
  configuredPath: string,
  store: TargetStore,
): ResolvedArtifactPath {
  const trimmed = configuredPath.trim();
  if (!GLOB_PATTERN_CHARS.test(trimmed)) {
    return { ok: true, path: resolve(cwd, trimmed) };
  }

  const matches = globSync(trimmed, { cwd })
    .filter((entry) => {
      try {
        return statSync(resolve(cwd, entry)).isFile();
      } catch {
        return false;
      }
    })
    .sort();

  const firstMatch = matches[0];
  if (firstMatch === undefined) {
    return {
      ok: false,
      errorCode: "ARTIFACT_NOT_FOUND",
      message: `No ${store} package matched glob "${configuredPath}".`,
      nextStep: `Run the ${store} build/package command or update stores.${store}.artifactPath in agent-fastlane.config.json.`,
      matches: [],
    };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      errorCode: "AMBIGUOUS_ARTIFACT",
      message: `Multiple ${store} packages (${matches.length}) matched glob "${configuredPath}": ${matches.join(", ")}.`,
      nextStep: `Narrow stores.${store}.artifactPath in agent-fastlane.config.json so it matches a single archive.`,
      matches,
    };
  }

  return { ok: true, path: resolve(cwd, firstMatch) };
}

/** Builds structured `details.browserFallback` metadata for `MISSING_FIRST_LISTING` envelopes. */
export function buildChromeBrowserFallback(params: {
  readonly cwd: string;
  readonly storeConfig?: ChromeStoreConfig;
  readonly privacyPolicyUrl?: string;
}): BrowserFallbackContext {
  let artifactPath: string | null = null;
  let manifestPath: string | null = null;

  if (params.storeConfig !== undefined) {
    manifestPath = resolve(params.cwd, params.storeConfig.manifestPath);
    try {
      const resolved = resolveArtifactPath(params.cwd, params.storeConfig.artifactPath, "chrome");
      artifactPath = resolved.ok
        ? resolved.path
        : resolve(params.cwd, params.storeConfig.artifactPath.trim());
    } catch {
      artifactPath = resolve(params.cwd, params.storeConfig.artifactPath.trim());
    }
  }

  return {
    artifactPath,
    manifestPath,
    dashboardUrl: CWS_DEVELOPER_DASHBOARD_URL,
    privacyPolicyUrl: params.privacyPolicyUrl ?? null,
    targetEnvKey: CWS_TARGET_ENV_KEY,
  };
}
