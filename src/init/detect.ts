import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  type AgentFastlaneConfig,
  AgentFastlaneConfigSchema,
  type ChromeStoreConfig,
  CONFIG_SCHEMA_VERSION,
  type FirefoxStoreConfig,
  type PackageManager,
  type ProjectFramework,
  type QualityGates,
  type StoresConfig,
} from "../config/schema.js";
import type { StoreScope } from "../envelope.js";

const PackageJsonSchema = z.object({
  name: z.string().trim().min(1).optional(),
  packageManager: z.string().trim().min(1).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

type ParsedPackageJson = z.infer<typeof PackageJsonSchema>;

const ExtensionManifestSchema = z.object({
  name: z.string().trim().min(1).optional(),
  manifest_version: z.number().optional(),
  browser_specific_settings: z
    .object({
      gecko: z
        .object({
          id: z.string().trim().min(1).optional(),
        })
        .optional(),
    })
    .optional(),
});

type ParsedExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

const WXT_CONFIG_CANDIDATES = [
  "wxt.config.ts",
  "wxt.config.mts",
  "wxt.config.cts",
  "wxt.config.js",
  "wxt.config.mjs",
] as const;

const VITE_CONFIG_CANDIDATES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
] as const;

const MANIFEST_CANDIDATES = ["manifest.json", "public/manifest.json", "src/manifest.json"] as const;

const VITE_EXTENSION_PACKAGES = [
  "@crxjs/vite-plugin",
  "vite-plugin-web-extension",
  "vite-plugin-browser-extension",
  "vite",
] as const;

export interface ProjectDetectionResult {
  readonly framework: ProjectFramework;
  readonly packageManager: PackageManager;
  readonly detectedFiles: readonly string[];
  readonly warnings: readonly string[];
  readonly config: AgentFastlaneConfig;
}

function readJsonSafely(filePath: string): unknown | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function readPackageJson(cwd: string, detectedFiles: string[]): ParsedPackageJson | null {
  const pkgPath = join(cwd, "package.json");
  const raw = readJsonSafely(pkgPath);
  if (raw === null) {
    return null;
  }
  detectedFiles.push("package.json");
  const parsed = PackageJsonSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function detectPackageManager(
  cwd: string,
  pkg: ParsedPackageJson | null,
  detectedFiles: string[],
): PackageManager {
  const declared = pkg?.packageManager?.toLowerCase();
  if (declared !== undefined) {
    if (declared.startsWith("pnpm@") || declared === "pnpm") {
      return "pnpm";
    }
    if (declared.startsWith("bun@") || declared === "bun") {
      return "bun";
    }
    if (declared.startsWith("yarn@") || declared === "yarn") {
      return "yarn";
    }
    if (declared.startsWith("npm@") || declared === "npm") {
      return "npm";
    }
  }

  const lockfiles: readonly (readonly [string, PackageManager])[] = [
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ];

  for (const [filename, manager] of lockfiles) {
    if (existsSync(join(cwd, filename))) {
      detectedFiles.push(filename);
      return manager;
    }
  }

  return "pnpm";
}

function formatRunScript(pm: PackageManager, scriptName: string): string {
  if (pm === "yarn") {
    return `yarn ${scriptName}`;
  }
  return `${pm} run ${scriptName}`;
}

function formatExecCommand(pm: PackageManager, binArgs: string): string {
  switch (pm) {
    case "pnpm":
      return `pnpm exec ${binArgs}`;
    case "npm":
      return `npx ${binArgs}`;
    case "yarn":
      return `yarn ${binArgs}`;
    case "bun":
      return `bunx ${binArgs}`;
  }
}

function hasDependency(pkg: ParsedPackageJson | null, name: string): boolean {
  if (pkg === null) {
    return false;
  }
  return pkg.dependencies?.[name] !== undefined || pkg.devDependencies?.[name] !== undefined;
}

function findFirstExisting(cwd: string, candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(join(cwd, candidate))) {
      return candidate;
    }
  }
  return undefined;
}

function pickScriptCommand(
  pm: PackageManager,
  scripts: Readonly<Record<string, string>> | undefined,
  candidates: readonly string[],
): string | undefined {
  if (scripts === undefined) {
    return undefined;
  }
  for (const name of candidates) {
    if (scripts[name] !== undefined) {
      return formatRunScript(pm, name);
    }
  }
  return undefined;
}

function detectManifest(
  cwd: string,
  detectedFiles: string[],
): { readonly path: string; readonly manifest: ParsedExtensionManifest } | null {
  for (const candidate of MANIFEST_CANDIDATES) {
    const raw = readJsonSafely(join(cwd, candidate));
    if (raw === null) {
      continue;
    }
    detectedFiles.push(candidate);
    const parsed = ExtensionManifestSchema.safeParse(raw);
    if (parsed.success) {
      return { path: candidate, manifest: parsed.data };
    }
  }
  return null;
}

function buildQualityGates(
  pm: PackageManager,
  scripts: Readonly<Record<string, string>> | undefined,
): QualityGates {
  const typecheck = pickScriptCommand(pm, scripts, ["typecheck", "type-check", "check"]);
  const lint = pickScriptCommand(pm, scripts, ["lint"]);
  const test = pickScriptCommand(pm, scripts, ["test"]);
  const build = pickScriptCommand(pm, scripts, ["build"]);

  return {
    ...(typecheck !== undefined ? { typecheck } : {}),
    ...(lint !== undefined ? { lint } : {}),
    ...(test !== undefined ? { test } : {}),
    ...(build !== undefined ? { build } : {}),
  };
}

function buildStoresConfig(params: {
  readonly framework: ProjectFramework;
  readonly pm: PackageManager;
  readonly scripts: Readonly<Record<string, string>> | undefined;
  readonly store: StoreScope;
  readonly manifestPath: string | undefined;
  readonly geckoAddonId: string | undefined;
}): StoresConfig {
  const { framework, pm, scripts, store, manifestPath, geckoAddonId } = params;

  let chrome: ChromeStoreConfig | undefined;
  let firefox: FirefoxStoreConfig | undefined;

  if (framework === "wxt") {
    const chromeBuild =
      pickScriptCommand(pm, scripts, ["zip:chrome", "zip", "build:chrome", "build"]) ??
      formatExecCommand(pm, "wxt zip");
    const firefoxBuild =
      pickScriptCommand(pm, scripts, ["zip:firefox", "build:firefox"]) ??
      formatExecCommand(pm, "wxt zip -b firefox");

    chrome = {
      enabled: true,
      artifactPath: ".output/*-chrome.zip",
      manifestPath: ".output/chrome-mv3/manifest.json",
      buildCommand: chromeBuild,
      publishTarget: "default",
    };

    firefox = {
      enabled: true,
      artifactPath: ".output/*-firefox.zip",
      manifestPath: ".output/firefox-mv3/manifest.json",
      buildCommand: firefoxBuild,
      ...(geckoAddonId !== undefined ? { addonId: geckoAddonId } : {}),
      channel: "listed",
      requiresSourceArchive: true,
      sourceArchivePath: ".output/source-code.zip",
    };
  } else if (framework === "vite") {
    const chromeBuild =
      pickScriptCommand(pm, scripts, ["build:chrome", "build"]) ??
      formatExecCommand(pm, "vite build");
    const firefoxBuild =
      pickScriptCommand(pm, scripts, ["build:firefox", "build"]) ??
      formatExecCommand(pm, "vite build");

    chrome = {
      enabled: true,
      artifactPath: "dist",
      manifestPath: "dist/manifest.json",
      buildCommand: chromeBuild,
      publishTarget: "default",
    };

    firefox = {
      enabled: true,
      artifactPath: "dist",
      manifestPath: "dist/manifest.json",
      buildCommand: firefoxBuild,
      ...(geckoAddonId !== undefined ? { addonId: geckoAddonId } : {}),
      channel: "listed",
      requiresSourceArchive: true,
      sourceArchivePath: "dist/source-code.zip",
    };
  } else {
    const resolvedManifestPath = manifestPath ?? "manifest.json";
    const manifestDir = dirname(resolvedManifestPath);
    const artifactPath = manifestDir === "." ? "." : manifestDir;
    const chromeBuild = pickScriptCommand(pm, scripts, ["build:chrome", "build"]);
    const firefoxBuild = pickScriptCommand(pm, scripts, ["build:firefox", "build"]);
    const hasBuild = chromeBuild !== undefined || firefoxBuild !== undefined;

    chrome = {
      enabled: true,
      artifactPath,
      manifestPath: resolvedManifestPath,
      ...(chromeBuild !== undefined ? { buildCommand: chromeBuild } : {}),
      publishTarget: "default",
    };

    firefox = {
      enabled: true,
      artifactPath,
      manifestPath: resolvedManifestPath,
      ...(firefoxBuild !== undefined ? { buildCommand: firefoxBuild } : {}),
      ...(geckoAddonId !== undefined ? { addonId: geckoAddonId } : {}),
      channel: "listed",
      requiresSourceArchive: hasBuild,
      ...(hasBuild ? { sourceArchivePath: "dist/source-code.zip" } : {}),
    };
  }

  return {
    ...(store === "all" || store === "chrome" ? { chrome } : {}),
    ...(store === "all" || store === "firefox" ? { firefox } : {}),
  };
}

export function detectExtensionProject(
  cwd: string,
  store: StoreScope = "all",
): ProjectDetectionResult {
  const detectedFiles: string[] = [];
  const warnings: string[] = [];

  const pkg = readPackageJson(cwd, detectedFiles);
  const packageManager = detectPackageManager(cwd, pkg, detectedFiles);

  const wxtConfig = findFirstExisting(cwd, WXT_CONFIG_CANDIDATES);
  if (wxtConfig !== undefined) {
    detectedFiles.push(wxtConfig);
  }
  const viteConfig = findFirstExisting(cwd, VITE_CONFIG_CANDIDATES);
  if (viteConfig !== undefined) {
    detectedFiles.push(viteConfig);
  }

  const detectedManifest = detectManifest(cwd, detectedFiles);

  let framework: ProjectFramework;
  if (wxtConfig !== undefined || hasDependency(pkg, "wxt")) {
    framework = "wxt";
  } else if (
    viteConfig !== undefined ||
    VITE_EXTENSION_PACKAGES.some((dep) => hasDependency(pkg, dep))
  ) {
    framework = "vite";
  } else {
    framework = "mv3";
    if (detectedManifest === null) {
      warnings.push(
        "No wxt.config.*, vite.config.*, or manifest.json was found; defaulted to plain MV3 layout (manifest.json).",
      );
    } else if (
      detectedManifest.manifest.manifest_version !== undefined &&
      detectedManifest.manifest.manifest_version !== 3
    ) {
      warnings.push(
        `Detected ${detectedManifest.path} with manifest_version=${detectedManifest.manifest.manifest_version}; Chrome Web Store requires Manifest V3.`,
      );
    }
  }

  const rawName = pkg?.name ?? detectedManifest?.manifest.name ?? basename(cwd);
  const name = rawName.trim().length > 0 ? rawName.trim() : "web-extension";
  const geckoAddonId = detectedManifest?.manifest.browser_specific_settings?.gecko?.id;

  const gitignorePath = join(cwd, ".gitignore");
  if (existsSync(gitignorePath)) {
    try {
      const gitignore = readFileSync(gitignorePath, "utf8");
      if (!/(^|\n)\s*\.env(\s|$|#)/m.test(gitignore)) {
        warnings.push(
          ".gitignore does not explicitly ignore .env; ensure store credentials are never committed.",
        );
      }
    } catch {
      // Non-fatal; skip .gitignore warning if unreadable
    }
  }

  const config = AgentFastlaneConfigSchema.parse({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    name,
    framework,
    packageManager,
    qualityGates: buildQualityGates(packageManager, pkg?.scripts),
    stores: buildStoresConfig({
      framework,
      pm: packageManager,
      scripts: pkg?.scripts,
      store,
      manifestPath: detectedManifest?.path,
      geckoAddonId,
    }),
  });

  return {
    framework,
    packageManager,
    detectedFiles,
    warnings,
    config,
  };
}
