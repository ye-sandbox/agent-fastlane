import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { ChromeStoreConfig, FirefoxStoreConfig } from "./schema.js";

const OptionalEnvStringSchema = z.preprocess((value) => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}, z.string().min(1).optional());

export const CwsEnvSchema = z.object({
  CWS_PUBLISHER_ID: OptionalEnvStringSchema,
  CWS_EXTENSION_ID: OptionalEnvStringSchema,
  CWS_CLIENT_ID: OptionalEnvStringSchema,
  CWS_CLIENT_SECRET: OptionalEnvStringSchema,
  CWS_REFRESH_TOKEN: OptionalEnvStringSchema,
  CWS_SERVICE_ACCOUNT_JSON: OptionalEnvStringSchema,
});

export type CwsEnv = z.infer<typeof CwsEnvSchema>;

export const AmoEnvSchema = z.object({
  AMO_API_KEY: OptionalEnvStringSchema,
  AMO_API_SECRET: OptionalEnvStringSchema,
  AMO_ADDON_ID: OptionalEnvStringSchema,
});

export type AmoEnv = z.infer<typeof AmoEnvSchema>;

export const FastlaneEnvSchema = CwsEnvSchema.extend(AmoEnvSchema.shape);

export type ValidatedEnv = z.infer<typeof FastlaneEnvSchema>;

export interface LoadValidatedEnvOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dotenvPath?: string;
}

export function parseDotenvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }

    const normalized = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eqIndex = normalized.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = normalized.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = normalized.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"');
      }
    } else {
      const inlineCommentIndex = value.indexOf(" #");
      if (inlineCommentIndex >= 0) {
        value = value.slice(0, inlineCommentIndex).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

export function loadValidatedEnv(options: LoadValidatedEnvOptions = {}): ValidatedEnv {
  const fileValues: Record<string, string> = {};
  if (options.dotenvPath !== undefined && existsSync(options.dotenvPath)) {
    const content = readFileSync(options.dotenvPath, "utf8");
    Object.assign(fileValues, parseDotenvContent(content));
  }

  const runtimeEnv = options.env ?? process.env;
  const merged: Record<string, string | undefined> = {
    ...fileValues,
  };

  for (const key of Object.keys(FastlaneEnvSchema.shape)) {
    const runtimeValue = runtimeEnv[key];
    if (runtimeValue !== undefined && runtimeValue.trim().length > 0) {
      merged[key] = runtimeValue;
    }
  }

  return FastlaneEnvSchema.parse(merged);
}

export type ChromeAuthMode = "oauth2" | "service_account";

export type ResolvedChromeCredentials =
  | {
      readonly ok: true;
      readonly authMode: "oauth2";
      readonly publisherId: string;
      readonly extensionId: string;
      readonly clientId: string;
      readonly clientSecret: string;
      readonly refreshToken: string;
    }
  | {
      readonly ok: true;
      readonly authMode: "service_account";
      readonly publisherId: string;
      readonly extensionId: string;
      readonly serviceAccountJson: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_FIRST_LISTING" | "MISSING_CREDENTIALS";
      readonly actionRequired: "human";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

export function resolveChromeCredentials(
  env: ValidatedEnv,
  storeConfig?: ChromeStoreConfig,
): ResolvedChromeCredentials {
  const publisherId = env.CWS_PUBLISHER_ID ?? storeConfig?.publisherId;
  const extensionId = env.CWS_EXTENSION_ID ?? storeConfig?.extensionId;

  if (extensionId === undefined) {
    return {
      ok: false,
      errorCode: "MISSING_FIRST_LISTING",
      actionRequired: "human",
      missingKeys: ["CWS_EXTENSION_ID"],
      nextStep:
        "Upload the initial extension package once in the Chrome Developer Dashboard to create the listing, then set CWS_EXTENSION_ID in .env (or stores.chrome.extensionId in agent-fastlane.config.json).",
    };
  }

  const missing: string[] = [];
  if (publisherId === undefined) {
    missing.push("CWS_PUBLISHER_ID");
  }

  if (env.CWS_SERVICE_ACCOUNT_JSON !== undefined) {
    if (missing.length > 0 || publisherId === undefined) {
      return {
        ok: false,
        errorCode: "MISSING_CREDENTIALS",
        actionRequired: "human",
        missingKeys: missing,
        nextStep: `Set ${missing.join(", ")} in .env or CI secrets before accessing Chrome Web Store API v2.`,
      };
    }

    return {
      ok: true,
      authMode: "service_account",
      publisherId,
      extensionId,
      serviceAccountJson: env.CWS_SERVICE_ACCOUNT_JSON,
    };
  }

  if (env.CWS_CLIENT_ID === undefined) {
    missing.push("CWS_CLIENT_ID");
  }
  if (env.CWS_CLIENT_SECRET === undefined) {
    missing.push("CWS_CLIENT_SECRET");
  }
  if (env.CWS_REFRESH_TOKEN === undefined) {
    missing.push("CWS_REFRESH_TOKEN");
  }

  if (
    missing.length > 0 ||
    publisherId === undefined ||
    env.CWS_CLIENT_ID === undefined ||
    env.CWS_CLIENT_SECRET === undefined ||
    env.CWS_REFRESH_TOKEN === undefined
  ) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: missing,
      nextStep: `Set ${missing.join(", ")} (or CWS_SERVICE_ACCOUNT_JSON + CWS_PUBLISHER_ID) in .env or CI secrets.`,
    };
  }

  return {
    ok: true,
    authMode: "oauth2",
    publisherId,
    extensionId,
    clientId: env.CWS_CLIENT_ID,
    clientSecret: env.CWS_CLIENT_SECRET,
    refreshToken: env.CWS_REFRESH_TOKEN,
  };
}

export type ResolvedFirefoxCredentials =
  | {
      readonly ok: true;
      readonly apiKey: string;
      readonly apiSecret: string;
      readonly addonId: string | undefined;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_CREDENTIALS";
      readonly actionRequired: "human";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

export function resolveFirefoxCredentials(
  env: ValidatedEnv,
  storeConfig?: FirefoxStoreConfig,
): ResolvedFirefoxCredentials {
  const missing: string[] = [];
  if (env.AMO_API_KEY === undefined) {
    missing.push("AMO_API_KEY");
  }
  if (env.AMO_API_SECRET === undefined) {
    missing.push("AMO_API_SECRET");
  }

  if (missing.length > 0 || env.AMO_API_KEY === undefined || env.AMO_API_SECRET === undefined) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: missing,
      nextStep: `Generate AMO JWT credentials at https://addons.mozilla.org/developers/addon/api/key/ and set ${missing.join(", ")} in .env or CI secrets.`,
    };
  }

  return {
    ok: true,
    apiKey: env.AMO_API_KEY,
    apiSecret: env.AMO_API_SECRET,
    addonId: env.AMO_ADDON_ID ?? storeConfig?.addonId,
  };
}

export interface EnvPresenceSummary {
  readonly chrome: {
    readonly authMode: ChromeAuthMode | "none";
    readonly hasPublisherId: boolean;
    readonly hasExtensionId: boolean;
  };
  readonly firefox: {
    readonly configured: boolean;
    readonly hasAddonId: boolean;
  };
}

export function summarizeEnvPresence(env: ValidatedEnv): EnvPresenceSummary {
  let chromeAuthMode: ChromeAuthMode | "none" = "none";
  if (env.CWS_SERVICE_ACCOUNT_JSON !== undefined) {
    chromeAuthMode = "service_account";
  } else if (
    env.CWS_CLIENT_ID !== undefined &&
    env.CWS_CLIENT_SECRET !== undefined &&
    env.CWS_REFRESH_TOKEN !== undefined
  ) {
    chromeAuthMode = "oauth2";
  }

  return {
    chrome: {
      authMode: chromeAuthMode,
      hasPublisherId: env.CWS_PUBLISHER_ID !== undefined,
      hasExtensionId: env.CWS_EXTENSION_ID !== undefined,
    },
    firefox: {
      configured: env.AMO_API_KEY !== undefined && env.AMO_API_SECRET !== undefined,
      hasAddonId: env.AMO_ADDON_ID !== undefined,
    },
  };
}
