import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { MISSING_FIRST_LISTING_NEXT_STEP } from "../config/browser-fallback.js";
import type { ValidatedEnv } from "../config/env.js";
import type {
  AgentFastlaneConfig,
  ChromeStoreConfig,
  EdgeStoreConfig,
  FirefoxStoreConfig,
} from "../config/schema.js";
import {
  type ActionRequired,
  type StoreScope,
  scrubString,
  type TargetStore,
} from "../envelope.js";

export type { TargetStore } from "../envelope.js";

export interface ManifestFinding {
  readonly store: TargetStore;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export interface StoreManifestAuditResult {
  readonly store: TargetStore;
  readonly ok: boolean;
  readonly manifestPath: string;
  readonly manifestVersion: number | null;
  readonly version: string | null;
  readonly addonId: string | null;
  readonly extensionId: string | null;
  readonly hasHostOrDataPermissions: boolean;
  readonly findings: readonly ManifestFinding[];
}

export interface ManifestAuditSummary {
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly actionRequired: ActionRequired;
  readonly nextStep: string | null;
  readonly stores: readonly StoreManifestAuditResult[];
  readonly warnings: readonly string[];
}

const StringArraySchema = z.array(z.string());

const RawManifestSchema = z
  .object({
    manifest_version: z.number().optional(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    icons: z.record(z.string(), z.string()).optional(),
    permissions: StringArraySchema.optional(),
    optional_permissions: StringArraySchema.optional(),
    host_permissions: StringArraySchema.optional(),
    update_url: z.string().optional(),
    externally_connectable: z
      .object({
        matches: StringArraySchema.optional(),
        ids: StringArraySchema.optional(),
      })
      .passthrough()
      .optional(),
    browser_specific_settings: z
      .object({
        gecko: z
          .object({
            id: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

type ParsedRawManifest = z.infer<typeof RawManifestSchema>;

const BROAD_HOST_PATTERNS = new Set(["<all_urls>", "*://*/*", "http://*/*", "https://*/*"]);
const DATA_SENSITIVE_PERMISSIONS = new Set([
  "cookies",
  "history",
  "bookmarks",
  "tabs",
  "webRequest",
  "webNavigation",
  "identity",
  "topSites",
]);
const EXTENSION_VERSION_PATTERN = /^\d+(?:\.\d+){0,3}$/;

export function resolveTargetStores(
  config: AgentFastlaneConfig,
  scope: StoreScope,
): readonly TargetStore[] {
  const requested = scope === "all" ? null : new Set(scope.split(",").map((part) => part.trim()));
  const targets: TargetStore[] = [];

  if ((requested === null || requested.has("chrome")) && config.stores.chrome?.enabled) {
    targets.push("chrome");
  }
  if ((requested === null || requested.has("edge")) && config.stores.edge?.enabled) {
    targets.push("edge");
  }
  if ((requested === null || requested.has("firefox")) && config.stores.firefox?.enabled) {
    targets.push("firefox");
  }
  if ((requested === null || requested.has("play")) && config.stores.play?.enabled) {
    targets.push("play");
  }
  if ((requested === null || requested.has("apple")) && config.stores.apple?.enabled) {
    targets.push("apple");
  }
  if ((requested === null || requested.has("github")) && config.stores.github?.enabled) {
    targets.push("github");
  }

  return targets;
}

function readAndParseManifest(
  manifestFullPath: string,
  store: TargetStore,
):
  | { readonly ok: true; readonly manifest: ParsedRawManifest }
  | { readonly ok: false; readonly finding: ManifestFinding; readonly code: string } {
  if (!existsSync(manifestFullPath)) {
    return {
      ok: false,
      code: "MANIFEST_NOT_FOUND",
      finding: {
        store,
        severity: "error",
        code: "MANIFEST_NOT_FOUND",
        message: `Manifest file not found at "${manifestFullPath}".`,
        field: "manifestPath",
      },
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(manifestFullPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Unable to read manifest.";
    return {
      ok: false,
      code: "MANIFEST_PARSE_ERROR",
      finding: {
        store,
        severity: "error",
        code: "MANIFEST_PARSE_ERROR",
        message: `Failed to read manifest "${manifestFullPath}": ${reason}`,
        field: "manifestPath",
      },
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Invalid JSON.";
    return {
      ok: false,
      code: "MANIFEST_PARSE_ERROR",
      finding: {
        store,
        severity: "error",
        code: "MANIFEST_PARSE_ERROR",
        message: `Invalid JSON in manifest "${manifestFullPath}": ${reason}`,
        field: "manifestPath",
      },
    };
  }

  const parsed = RawManifestSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      code: "POLICY_VIOLATION",
      finding: {
        store,
        severity: "error",
        code: "POLICY_VIOLATION",
        message: `Manifest "${manifestFullPath}" has invalid top-level field types.`,
        field: "manifest",
      },
    };
  }

  return { ok: true, manifest: parsed.data };
}

function auditCommonManifestFields(
  manifest: ParsedRawManifest,
  manifestDir: string,
  store: TargetStore,
  findings: ManifestFinding[],
): { readonly hasHostOrDataPermissions: boolean } {
  if (manifest.name === undefined || manifest.name.trim().length === 0) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: "Manifest `name` is required and must be a non-empty string.",
      field: "name",
    });
  }

  if (manifest.version === undefined || !EXTENSION_VERSION_PATTERN.test(manifest.version.trim())) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: `Manifest \`version\` ("${manifest.version ?? ""}") must consist of 1 to 4 dot-separated integers (e.g. "1.2.3").`,
      field: "version",
    });
  }

  const icons = manifest.icons;
  if (icons === undefined || Object.keys(icons).length === 0) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: "Manifest `icons` is required and must declare store icon paths.",
      field: "icons",
    });
  } else {
    for (const [size, relPath] of Object.entries(icons)) {
      const iconFullPath = resolve(manifestDir, relPath);
      if (!existsSync(iconFullPath)) {
        findings.push({
          store,
          severity: "error",
          code: "POLICY_VIOLATION",
          message: `Declared icon "${size}" (${relPath}) does not exist at "${iconFullPath}".`,
          field: `icons.${size}`,
        });
      }
    }
  }

  const permissions = manifest.permissions ?? [];
  const optionalPermissions = manifest.optional_permissions ?? [];
  const hostPermissions = manifest.host_permissions ?? [];

  for (const host of hostPermissions) {
    if (BROAD_HOST_PATTERNS.has(host)) {
      findings.push({
        store,
        severity: "warning",
        code: "BROAD_HOST_PERMISSION",
        message: `Broad host permission "${host}" triggers extended store review; narrow host patterns if possible.`,
        field: "host_permissions",
      });
    }
  }

  for (const perm of permissions) {
    if (BROAD_HOST_PATTERNS.has(perm)) {
      findings.push({
        store,
        severity: "warning",
        code: "BROAD_HOST_PERMISSION",
        message: `Broad host pattern "${perm}" in \`permissions\` triggers extended store review.`,
        field: "permissions",
      });
    }
    if (perm === "debugger") {
      findings.push({
        store,
        severity: "warning",
        code: "SENSITIVE_PERMISSION",
        message:
          "Permission `debugger` requires explicit review justification during store submission.",
        field: "permissions",
      });
    }
  }

  if (manifest.update_url !== undefined) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: "Manifest `update_url` must be omitted for store-hosted extensions.",
      field: "update_url",
    });
  }

  const hasHostOrDataPermissions =
    hostPermissions.length > 0 ||
    permissions.some((p) => DATA_SENSITIVE_PERMISSIONS.has(p) || BROAD_HOST_PATTERNS.has(p)) ||
    optionalPermissions.some(
      (p) => DATA_SENSITIVE_PERMISSIONS.has(p) || BROAD_HOST_PATTERNS.has(p),
    );

  return { hasHostOrDataPermissions };
}

function auditChromiumMv3Manifest(params: {
  readonly store: "chrome" | "edge";
  readonly cwd: string;
  readonly manifestPathValue: string;
  readonly identifier: string | null;
  readonly missingIdentifierFinding?: ManifestFinding;
}): StoreManifestAuditResult {
  const { store, cwd, manifestPathValue, identifier, missingIdentifierFinding } = params;
  const storeLabel = store === "chrome" ? "Chrome Web Store" : "Microsoft Edge Add-ons";
  const manifestPath = resolve(cwd, manifestPathValue);
  const findings: ManifestFinding[] = [];

  if (identifier === null && missingIdentifierFinding !== undefined) {
    findings.push(missingIdentifierFinding);
  }

  const loaded = readAndParseManifest(manifestPath, store);
  if (!loaded.ok) {
    findings.push(loaded.finding);
    return {
      store,
      ok: false,
      manifestPath,
      manifestVersion: null,
      version: null,
      addonId: null,
      extensionId: identifier,
      hasHostOrDataPermissions: false,
      findings,
    };
  }

  const { manifest } = loaded;
  if (manifest.manifest_version !== 3) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: `${storeLabel} requires \`manifest_version: 3\` (found ${String(manifest.manifest_version ?? "undefined")}).`,
      field: "manifest_version",
    });
  }

  const { hasHostOrDataPermissions } = auditCommonManifestFields(
    manifest,
    dirname(manifestPath),
    store,
    findings,
  );

  const icons = manifest.icons ?? {};
  for (const requiredSize of ["16", "48", "128"] as const) {
    if (icons[requiredSize] === undefined) {
      findings.push({
        store,
        severity: "error",
        code: "POLICY_VIOLATION",
        message: `${storeLabel} manifest requires icon size "${requiredSize}" in \`icons\`.`,
        field: `icons.${requiredSize}`,
      });
    }
  }

  const permissions = manifest.permissions ?? [];
  if (manifest.manifest_version === 3 && permissions.includes("webRequestBlocking")) {
    findings.push({
      store,
      severity: "error",
      code: "POLICY_VIOLATION",
      message: `Permission \`webRequestBlocking\` is prohibited in ${storeLabel} MV3 submissions; use \`declarativeNetRequest\`.`,
      field: "permissions",
    });
  }

  const connectableMatches = manifest.externally_connectable?.matches ?? [];
  for (const pattern of connectableMatches) {
    if (
      pattern === "<all_urls>" ||
      pattern.startsWith("http://*/*") ||
      pattern.startsWith("https://*/*") ||
      pattern.includes("*://*/*")
    ) {
      findings.push({
        store,
        severity: "error",
        code: "POLICY_VIOLATION",
        message: `\`externally_connectable.matches\` entry "${pattern}" is overly broad and rejected by ${storeLabel}.`,
        field: "externally_connectable.matches",
      });
    }
  }

  const hasErrors = findings.some((f) => f.severity === "error");
  return {
    store,
    ok: !hasErrors,
    manifestPath,
    manifestVersion: manifest.manifest_version ?? null,
    version: manifest.version ?? null,
    addonId: null,
    extensionId: identifier,
    hasHostOrDataPermissions,
    findings,
  };
}

function auditChromeManifest(params: {
  readonly cwd: string;
  readonly storeConfig: ChromeStoreConfig;
  readonly env: ValidatedEnv;
}): StoreManifestAuditResult {
  const extensionId = params.env.CWS_EXTENSION_ID ?? params.storeConfig.extensionId ?? null;
  return auditChromiumMv3Manifest({
    store: "chrome",
    cwd: params.cwd,
    manifestPathValue: params.storeConfig.manifestPath,
    identifier: extensionId,
    missingIdentifierFinding: {
      store: "chrome",
      severity: "error",
      code: "MISSING_FIRST_LISTING",
      message:
        "Chrome Web Store `extensionId` is not configured (`CWS_EXTENSION_ID` or `stores.chrome.extensionId`).",
      field: "extensionId",
    },
  });
}

function auditEdgeManifest(params: {
  readonly cwd: string;
  readonly storeConfig: EdgeStoreConfig;
  readonly env: ValidatedEnv;
}): StoreManifestAuditResult {
  const productId = params.env.EDGE_PRODUCT_ID ?? params.storeConfig.productId ?? null;
  return auditChromiumMv3Manifest({
    store: "edge",
    cwd: params.cwd,
    manifestPathValue: params.storeConfig.manifestPath,
    identifier: productId,
    missingIdentifierFinding: {
      store: "edge",
      severity: "warning",
      code: "MISSING_PRODUCT_ID",
      message:
        "Microsoft Edge Add-ons `productId` is not configured (`EDGE_PRODUCT_ID` or `stores.edge.productId`).",
      field: "productId",
    },
  });
}

function auditFirefoxManifest(params: {
  readonly cwd: string;
  readonly storeConfig: FirefoxStoreConfig;
  readonly env: ValidatedEnv;
}): StoreManifestAuditResult {
  const { cwd, storeConfig, env } = params;
  const manifestPath = resolve(cwd, storeConfig.manifestPath);
  const findings: ManifestFinding[] = [];

  const loaded = readAndParseManifest(manifestPath, "firefox");
  if (!loaded.ok) {
    findings.push(loaded.finding);
    return {
      store: "firefox",
      ok: false,
      manifestPath,
      manifestVersion: null,
      version: null,
      addonId: env.AMO_ADDON_ID ?? storeConfig.addonId ?? null,
      extensionId: null,
      hasHostOrDataPermissions: false,
      findings,
    };
  }

  const { manifest } = loaded;
  const geckoId = manifest.browser_specific_settings?.gecko?.id?.trim();
  const addonId =
    env.AMO_ADDON_ID ?? storeConfig.addonId ?? (geckoId && geckoId.length > 0 ? geckoId : null);

  if (manifest.manifest_version === 2) {
    findings.push({
      store: "firefox",
      severity: "warning",
      code: "LEGACY_MV2",
      message: "Firefox manifest uses `manifest_version: 2`; consider migrating to MV3.",
      field: "manifest_version",
    });
  } else if (manifest.manifest_version !== 3) {
    findings.push({
      store: "firefox",
      severity: "error",
      code: "POLICY_VIOLATION",
      message: `Firefox AMO requires \`manifest_version\` 2 or 3 (found ${String(manifest.manifest_version ?? "undefined")}).`,
      field: "manifest_version",
    });
  }

  const { hasHostOrDataPermissions } = auditCommonManifestFields(
    manifest,
    dirname(manifestPath),
    "firefox",
    findings,
  );

  const icons = manifest.icons ?? {};
  if (icons["48"] === undefined) {
    findings.push({
      store: "firefox",
      severity: "error",
      code: "POLICY_VIOLATION",
      message: 'Firefox AMO manifest requires icon size "48" in `icons`.',
      field: "icons.48",
    });
  }
  if (icons["96"] === undefined && icons["128"] === undefined) {
    findings.push({
      store: "firefox",
      severity: "error",
      code: "POLICY_VIOLATION",
      message: 'Firefox AMO manifest requires a high-res icon ("96" or "128") in `icons`.',
      field: "icons",
    });
  }

  if (addonId === null) {
    if (storeConfig.channel === "unlisted" || manifest.manifest_version === 3) {
      findings.push({
        store: "firefox",
        severity: "error",
        code: "POLICY_VIOLATION",
        message:
          "Firefox MV3 / unlisted add-ons require `browser_specific_settings.gecko.id` in manifest.json (or `AMO_ADDON_ID` / `stores.firefox.addonId`).",
        field: "browser_specific_settings.gecko.id",
      });
    } else {
      findings.push({
        store: "firefox",
        severity: "warning",
        code: "MISSING_GECKO_ID",
        message:
          "`browser_specific_settings.gecko.id` is not set; AMO will assign a GUID on first listed upload unless configured.",
        field: "browser_specific_settings.gecko.id",
      });
    }
  }

  const hasErrors = findings.some((f) => f.severity === "error");
  return {
    store: "firefox",
    ok: !hasErrors,
    manifestPath,
    manifestVersion: manifest.manifest_version ?? null,
    version: manifest.version ?? null,
    addonId,
    extensionId: null,
    hasHostOrDataPermissions,
    findings,
  };
}

export function auditManifests(params: {
  readonly cwd: string;
  readonly config: AgentFastlaneConfig;
  readonly env: ValidatedEnv;
  readonly scope: StoreScope;
}): ManifestAuditSummary {
  const targets = resolveTargetStores(params.config, params.scope);
  if (targets.length === 0) {
    return {
      ok: false,
      errorCode: "STORE_NOT_CONFIGURED",
      actionRequired: "agent",
      nextStep: `No enabled store targets match --stores=${params.scope} in agent-fastlane.config.json.`,
      stores: [],
      warnings: [],
    };
  }

  const stores: StoreManifestAuditResult[] = [];
  for (const target of targets) {
    if (target === "chrome" && params.config.stores.chrome !== undefined) {
      stores.push(
        auditChromeManifest({
          cwd: params.cwd,
          storeConfig: params.config.stores.chrome,
          env: params.env,
        }),
      );
    }
    if (target === "edge" && params.config.stores.edge !== undefined) {
      stores.push(
        auditEdgeManifest({
          cwd: params.cwd,
          storeConfig: params.config.stores.edge,
          env: params.env,
        }),
      );
    }
    if (target === "firefox" && params.config.stores.firefox !== undefined) {
      stores.push(
        auditFirefoxManifest({
          cwd: params.cwd,
          storeConfig: params.config.stores.firefox,
          env: params.env,
        }),
      );
    }
  }

  if (stores.length === 0) {
    return {
      ok: true,
      errorCode: null,
      actionRequired: "none",
      nextStep: null,
      stores: [],
      warnings: [],
    };
  }

  const errors = stores.flatMap((s) => s.findings.filter((f) => f.severity === "error"));
  const warnings = stores.flatMap((s) =>
    s.findings.filter((f) => f.severity === "warning").map((f) => `[${f.store}] ${f.message}`),
  );

  const missingFirstListing = errors.find((f) => f.code === "MISSING_FIRST_LISTING");
  if (missingFirstListing !== undefined) {
    return {
      ok: false,
      errorCode: "MISSING_FIRST_LISTING",
      actionRequired: "agent",
      nextStep: MISSING_FIRST_LISTING_NEXT_STEP,
      stores,
      warnings,
    };
  }

  const firstError = errors[0];
  if (firstError !== undefined) {
    return {
      ok: false,
      errorCode: firstError.code,
      actionRequired: "agent",
      nextStep: `Fix [${firstError.store}] ${firstError.message}`,
      stores,
      warnings,
    };
  }

  return {
    ok: true,
    errorCode: null,
    actionRequired: "none",
    nextStep: null,
    stores,
    warnings,
  };
}
