import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { MISSING_FIRST_LISTING_NEXT_STEP } from "./browser-fallback.js";
import type {
  AppleStoreConfig,
  ChromeStoreConfig,
  EdgeStoreConfig,
  FirefoxStoreConfig,
  GithubReleasesStoreConfig,
  PlayStoreConfig,
} from "./schema.js";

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

export const PlayEnvSchema = z.object({
  PLAY_PACKAGE_NAME: OptionalEnvStringSchema,
  PLAY_SERVICE_ACCOUNT_JSON: OptionalEnvStringSchema,
  PLAY_UPLOAD_KEYSTORE_PATH: OptionalEnvStringSchema,
  PLAY_UPLOAD_CERT_PATH: OptionalEnvStringSchema,
});

export type PlayEnv = z.infer<typeof PlayEnvSchema>;

export const AscEnvSchema = z.object({
  ASC_KEY_ID: OptionalEnvStringSchema,
  ASC_ISSUER_ID: OptionalEnvStringSchema,
  ASC_PRIVATE_KEY: OptionalEnvStringSchema,
  ASC_APP_ID: OptionalEnvStringSchema,
  ASC_BUNDLE_ID: OptionalEnvStringSchema,
});

export type AscEnv = z.infer<typeof AscEnvSchema>;

export const EdgeEnvSchema = z.object({
  EDGE_CLIENT_ID: OptionalEnvStringSchema,
  EDGE_API_KEY: OptionalEnvStringSchema,
  EDGE_PRODUCT_ID: OptionalEnvStringSchema,
});

export type EdgeEnv = z.infer<typeof EdgeEnvSchema>;

export const GithubEnvSchema = z.object({
  GITHUB_TOKEN: OptionalEnvStringSchema,
  GITHUB_REPOSITORY: OptionalEnvStringSchema,
  GITHUB_OWNER: OptionalEnvStringSchema,
  GITHUB_REPO: OptionalEnvStringSchema,
});

export type GithubEnv = z.infer<typeof GithubEnvSchema>;

export const FastlaneEnvSchema = CwsEnvSchema.extend(AmoEnvSchema.shape)
  .extend(PlayEnvSchema.shape)
  .extend(AscEnvSchema.shape)
  .extend(EdgeEnvSchema.shape)
  .extend(GithubEnvSchema.shape);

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
      readonly actionRequired: "agent" | "human";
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
      actionRequired: "agent",
      missingKeys: ["CWS_EXTENSION_ID"],
      nextStep: MISSING_FIRST_LISTING_NEXT_STEP,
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

export type ResolvedPlayCredentials =
  | {
      readonly ok: true;
      readonly packageName: string;
      readonly serviceAccountJson: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_CREDENTIALS";
      readonly actionRequired: "human";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

export function resolvePlayCredentials(
  env: ValidatedEnv,
  storeConfig?: PlayStoreConfig,
): ResolvedPlayCredentials {
  const packageName = env.PLAY_PACKAGE_NAME ?? storeConfig?.packageName;
  const missing: string[] = [];

  if (packageName === undefined) {
    missing.push("PLAY_PACKAGE_NAME");
  }
  if (env.PLAY_SERVICE_ACCOUNT_JSON === undefined) {
    missing.push("PLAY_SERVICE_ACCOUNT_JSON");
  }

  if (
    missing.length > 0 ||
    packageName === undefined ||
    env.PLAY_SERVICE_ACCOUNT_JSON === undefined
  ) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: missing,
      nextStep: `Set ${missing.join(", ")} (or stores.play.packageName for packageName) in .env or CI secrets before accessing Google Play Android Publisher API v3.`,
    };
  }

  return {
    ok: true,
    packageName,
    serviceAccountJson: env.PLAY_SERVICE_ACCOUNT_JSON,
  };
}

export type ResolvedAppleCredentials =
  | {
      readonly ok: true;
      readonly keyId: string;
      readonly issuerId: string;
      readonly privateKey: string;
      readonly appId: string | undefined;
      readonly bundleId: string | undefined;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_CREDENTIALS";
      readonly actionRequired: "human";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

export function resolveAppleCredentials(
  env: ValidatedEnv,
  storeConfig?: AppleStoreConfig,
): ResolvedAppleCredentials {
  const missing: string[] = [];
  if (env.ASC_KEY_ID === undefined) {
    missing.push("ASC_KEY_ID");
  }
  if (env.ASC_ISSUER_ID === undefined) {
    missing.push("ASC_ISSUER_ID");
  }
  if (env.ASC_PRIVATE_KEY === undefined) {
    missing.push("ASC_PRIVATE_KEY");
  }

  if (
    missing.length > 0 ||
    env.ASC_KEY_ID === undefined ||
    env.ASC_ISSUER_ID === undefined ||
    env.ASC_PRIVATE_KEY === undefined
  ) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: missing,
      nextStep: `Generate an App Store Connect API Key (.p8) and set ${missing.join(", ")} in .env or CI secrets.`,
    };
  }

  return {
    ok: true,
    keyId: env.ASC_KEY_ID,
    issuerId: env.ASC_ISSUER_ID,
    privateKey: env.ASC_PRIVATE_KEY,
    appId: env.ASC_APP_ID ?? storeConfig?.appId,
    bundleId: env.ASC_BUNDLE_ID ?? storeConfig?.bundleId,
  };
}

export type ResolvedEdgeCredentials =
  | {
      readonly ok: true;
      readonly clientId: string;
      readonly apiKey: string;
      readonly productId: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_CREDENTIALS";
      readonly actionRequired: "human";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

export function resolveEdgeCredentials(
  env: ValidatedEnv,
  storeConfig?: EdgeStoreConfig,
): ResolvedEdgeCredentials {
  const productId = env.EDGE_PRODUCT_ID ?? storeConfig?.productId;
  const missing: string[] = [];

  if (env.EDGE_CLIENT_ID === undefined) {
    missing.push("EDGE_CLIENT_ID");
  }
  if (env.EDGE_API_KEY === undefined) {
    missing.push("EDGE_API_KEY");
  }
  if (productId === undefined) {
    missing.push("EDGE_PRODUCT_ID");
  }

  if (
    missing.length > 0 ||
    env.EDGE_CLIENT_ID === undefined ||
    env.EDGE_API_KEY === undefined ||
    productId === undefined
  ) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: missing,
      nextStep: `Generate Edge Add-ons API v1.1 credentials in Microsoft Partner Center and set ${missing.join(", ")} (or stores.edge.productId for productId) in .env or CI secrets.`,
    };
  }

  return {
    ok: true,
    clientId: env.EDGE_CLIENT_ID,
    apiKey: env.EDGE_API_KEY,
    productId,
  };
}

export type ResolvedGithubCredentials =
  | {
      readonly ok: true;
      readonly token: string;
      readonly owner: string;
      readonly repo: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: "MISSING_CREDENTIALS";
      readonly actionRequired: "human" | "agent";
      readonly missingKeys: readonly string[];
      readonly nextStep: string;
    };

function parseGithubRepositorySlug(
  slug: string | undefined,
): { readonly owner: string; readonly repo: string } | undefined {
  if (slug === undefined) {
    return undefined;
  }
  const parts = slug
    .trim()
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
    return undefined;
  }
  return { owner: parts[0], repo: parts[1] };
}

export function resolveGithubCredentials(
  env: ValidatedEnv,
  storeConfig?: GithubReleasesStoreConfig,
): ResolvedGithubCredentials {
  const fromRepoSlug = parseGithubRepositorySlug(env.GITHUB_REPOSITORY);
  const owner = storeConfig?.owner ?? env.GITHUB_OWNER ?? fromRepoSlug?.owner;
  const repo = storeConfig?.repo ?? env.GITHUB_REPO ?? fromRepoSlug?.repo;

  const missing: string[] = [];
  if (env.GITHUB_TOKEN === undefined) {
    missing.push("GITHUB_TOKEN");
  }
  if (owner === undefined) {
    missing.push("GITHUB_OWNER (or stores.github.owner / GITHUB_REPOSITORY)");
  }
  if (repo === undefined) {
    missing.push("GITHUB_REPO (or stores.github.repo / GITHUB_REPOSITORY)");
  }

  if (
    missing.length > 0 ||
    env.GITHUB_TOKEN === undefined ||
    owner === undefined ||
    repo === undefined
  ) {
    return {
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: env.GITHUB_TOKEN === undefined ? "human" : "agent",
      missingKeys: missing,
      nextStep: `Provide ${missing.join(", ")} in .env, environment variables, or agent-fastlane.config.json.`,
    };
  }

  return {
    ok: true,
    token: env.GITHUB_TOKEN,
    owner,
    repo,
  };
}

export interface EnvPresenceSummary {
  readonly chrome: {
    readonly authMode: ChromeAuthMode | "none";
    readonly hasPublisherId: boolean;
    readonly hasExtensionId: boolean;
  };
  readonly edge: {
    readonly configured: boolean;
    readonly hasProductId: boolean;
  };
  readonly firefox: {
    readonly configured: boolean;
    readonly hasAddonId: boolean;
  };
  readonly play: {
    readonly configured: boolean;
    readonly hasPackageName: boolean;
  };
  readonly apple: {
    readonly configured: boolean;
    readonly hasAppId: boolean;
    readonly hasBundleId: boolean;
  };
  readonly github: {
    readonly configured: boolean;
    readonly hasRepository: boolean;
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
    edge: {
      configured: env.EDGE_CLIENT_ID !== undefined && env.EDGE_API_KEY !== undefined,
      hasProductId: env.EDGE_PRODUCT_ID !== undefined,
    },
    firefox: {
      configured: env.AMO_API_KEY !== undefined && env.AMO_API_SECRET !== undefined,
      hasAddonId: env.AMO_ADDON_ID !== undefined,
    },
    play: {
      configured: env.PLAY_SERVICE_ACCOUNT_JSON !== undefined,
      hasPackageName: env.PLAY_PACKAGE_NAME !== undefined,
    },
    apple: {
      configured:
        env.ASC_KEY_ID !== undefined &&
        env.ASC_ISSUER_ID !== undefined &&
        env.ASC_PRIVATE_KEY !== undefined,
      hasAppId: env.ASC_APP_ID !== undefined,
      hasBundleId: env.ASC_BUNDLE_ID !== undefined,
    },
    github: {
      configured: env.GITHUB_TOKEN !== undefined,
      hasRepository:
        parseGithubRepositorySlug(env.GITHUB_REPOSITORY) !== undefined ||
        (env.GITHUB_OWNER !== undefined && env.GITHUB_REPO !== undefined),
    },
  };
}
