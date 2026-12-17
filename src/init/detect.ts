import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  type AgentFastlaneConfig,
  AgentFastlaneConfigSchema,
  type AppleStoreConfig,
  type ChromeStoreConfig,
  CONFIG_SCHEMA_VERSION,
  type EdgeStoreConfig,
  type FirefoxStoreConfig,
  type GithubReleasesStoreConfig,
  type PackageManager,
  type PlayStoreConfig,
  type ProjectFramework,
  type QualityGates,
  type StoresConfig,
} from "../config/schema.js";
import type { StoreScope, TargetStore } from "../envelope.js";

const PackageJsonSchema = z.object({
  name: z.string().trim().min(1).optional(),
  packageManager: z.string().trim().min(1).optional(),
  repository: z
    .union([z.string(), z.object({ url: z.string().optional() }).passthrough()])
    .optional(),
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

const ANDROID_GRADLE_CANDIDATES = [
  "android/app/build.gradle.kts",
  "android/app/build.gradle",
  "app/build.gradle.kts",
  "app/build.gradle",
] as const;

const ANDROID_MANIFEST_CANDIDATES = [
  "android/app/src/main/AndroidManifest.xml",
  "app/src/main/AndroidManifest.xml",
] as const;

interface AndroidDetection {
  readonly detected: boolean;
  readonly hasAndroidSubdir: boolean;
  readonly packageName: string | undefined;
  readonly gradlewPath: string | undefined;
}

interface IosDetection {
  readonly detected: boolean;
  readonly hasIosSubdir: boolean;
  readonly bundleId: string | undefined;
  readonly projectName: string | undefined;
}

function findMatchingDirEntry(dirPath: string, suffix: string): string | undefined {
  if (!existsSync(dirPath)) {
    return undefined;
  }
  try {
    const entries = readdirSync(dirPath);
    return entries.find((entry) => entry.endsWith(suffix));
  } catch {
    return undefined;
  }
}

function extractAndroidPackageName(cwd: string, detectedFiles: string[]): string | undefined {
  for (const candidate of ANDROID_GRADLE_CANDIDATES) {
    const fullPath = join(cwd, candidate);
    if (!existsSync(fullPath)) {
      continue;
    }
    detectedFiles.push(candidate);
    try {
      const content = readFileSync(fullPath, "utf8");
      const match = content.match(/\bapplicationId\s*(?:=\s*)?["']([A-Za-z][A-Za-z0-9_.]*)["']/);
      if (match?.[1] !== undefined) {
        return match[1];
      }
    } catch {
      // Ignore unreadable gradle file
    }
  }

  for (const candidate of ANDROID_MANIFEST_CANDIDATES) {
    const fullPath = join(cwd, candidate);
    if (!existsSync(fullPath)) {
      continue;
    }
    detectedFiles.push(candidate);
    try {
      const content = readFileSync(fullPath, "utf8");
      const match = content.match(/\bpackage\s*=\s*["']([A-Za-z][A-Za-z0-9_.]*)["']/);
      if (match?.[1] !== undefined) {
        return match[1];
      }
    } catch {
      // Ignore unreadable manifest file
    }
  }

  return undefined;
}

function detectAndroidProject(cwd: string, detectedFiles: string[]): AndroidDetection {
  const hasAndroidSubdir = existsSync(join(cwd, "android"));
  const gradlewPath = existsSync(join(cwd, "android", "gradlew"))
    ? "./android/gradlew"
    : existsSync(join(cwd, "gradlew"))
      ? "./gradlew"
      : undefined;
  if (gradlewPath === "./android/gradlew") {
    detectedFiles.push("android/gradlew");
  } else if (gradlewPath === "./gradlew") {
    detectedFiles.push("gradlew");
  }

  const packageName = extractAndroidPackageName(cwd, detectedFiles);
  const detected =
    packageName !== undefined ||
    gradlewPath !== undefined ||
    ANDROID_GRADLE_CANDIDATES.some((p) => existsSync(join(cwd, p))) ||
    ANDROID_MANIFEST_CANDIDATES.some((p) => existsSync(join(cwd, p)));

  return {
    detected,
    hasAndroidSubdir,
    packageName,
    gradlewPath,
  };
}

function extractPlistStringValue(content: string, key: string): string | undefined {
  const regex = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>\\s*([^<$][^<]*)\\s*</string>`);
  const match = content.match(regex);
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function detectIosProject(cwd: string, detectedFiles: string[]): IosDetection {
  const hasIosSubdir = existsSync(join(cwd, "ios"));
  const iosRoot = hasIosSubdir ? join(cwd, "ios") : cwd;
  const prefix = hasIosSubdir ? "ios/" : "";

  const xcodeproj =
    findMatchingDirEntry(iosRoot, ".xcworkspace") ?? findMatchingDirEntry(iosRoot, ".xcodeproj");
  if (xcodeproj !== undefined) {
    detectedFiles.push(`${prefix}${xcodeproj}`);
  }

  const exportOptionsRel = existsSync(join(cwd, "ios", "ExportOptions.plist"))
    ? "ios/ExportOptions.plist"
    : existsSync(join(cwd, "ExportOptions.plist"))
      ? "ExportOptions.plist"
      : undefined;
  if (exportOptionsRel !== undefined) {
    detectedFiles.push(exportOptionsRel);
  }

  const podfileRel = existsSync(join(cwd, "ios", "Podfile"))
    ? "ios/Podfile"
    : existsSync(join(cwd, "Podfile"))
      ? "Podfile"
      : undefined;
  if (podfileRel !== undefined) {
    detectedFiles.push(podfileRel);
  }

  let bundleId: string | undefined;
  const projectName = xcodeproj?.replace(/\.(xcodeproj|xcworkspace)$/, "");
  const infoPlistCandidates = [
    ...(projectName !== undefined ? [`${prefix}${projectName}/Info.plist`] : []),
    `${prefix}Info.plist`,
  ];
  for (const rel of infoPlistCandidates) {
    const fullPath = join(cwd, rel);
    if (!existsSync(fullPath)) {
      continue;
    }
    detectedFiles.push(rel);
    try {
      const content = readFileSync(fullPath, "utf8");
      bundleId = extractPlistStringValue(content, "CFBundleIdentifier");
      if (bundleId !== undefined) {
        break;
      }
    } catch {
      // Ignore unreadable Info.plist
    }
  }

  const detected =
    xcodeproj !== undefined || exportOptionsRel !== undefined || podfileRel !== undefined;

  return {
    detected,
    hasIosSubdir,
    bundleId,
    projectName,
  };
}

function scopeTargetsStore(
  scope: StoreScope,
  target: TargetStore,
  framework: ProjectFramework,
): boolean {
  if (scope === "all") {
    if (framework === "android") {
      return target === "play";
    }
    if (framework === "ios") {
      return target === "apple";
    }
    if (framework === "mobile") {
      return target === "play" || target === "apple";
    }
    return target === "chrome" || target === "firefox";
  }

  return scope.split(",").includes(target);
}

function parseGithubSlugFromUrl(
  rawUrl: string,
): { readonly owner: string; readonly repo: string } | undefined {
  const match = rawUrl.trim().match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?\/?$/i);
  if (match && match[1] && match[2]) {
    return { owner: match[1], repo: match[2] };
  }
  return undefined;
}

function detectGithubRepository(
  cwd: string,
  pkg: Record<string, unknown> | null,
): { readonly owner: string; readonly repo: string } | undefined {
  if (pkg !== null) {
    const repoField = pkg.repository;
    if (typeof repoField === "string") {
      const parsed = parseGithubSlugFromUrl(repoField);
      if (parsed !== undefined) {
        return parsed;
      }
    } else if (typeof repoField === "object" && repoField !== null) {
      const url = (repoField as Record<string, unknown>).url;
      if (typeof url === "string") {
        const parsed = parseGithubSlugFromUrl(url);
        if (parsed !== undefined) {
          return parsed;
        }
      }
    }
  }

  const gitConfigPath = join(cwd, ".git", "config");
  if (existsSync(gitConfigPath)) {
    try {
      const content = readFileSync(gitConfigPath, "utf8");
      const urlMatch = content.match(/^\s*url\s*=\s*(.+)$/m);
      if (urlMatch?.[1]) {
        return parseGithubSlugFromUrl(urlMatch[1]);
      }
    } catch {
      // Ignore unreadable .git/config
    }
  }
  return undefined;
}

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
  readonly cwd: string;
  readonly pkg: Record<string, unknown> | null;
  readonly framework: ProjectFramework;
  readonly pm: PackageManager;
  readonly scripts: Readonly<Record<string, string>> | undefined;
  readonly store: StoreScope;
  readonly manifestPath: string | undefined;
  readonly geckoAddonId: string | undefined;
  readonly android: AndroidDetection;
  readonly ios: IosDetection;
}): StoresConfig {
  const { cwd, pkg, framework, pm, scripts, store, manifestPath, geckoAddonId, android, ios } =
    params;

  let chrome: ChromeStoreConfig | undefined;
  let edge: EdgeStoreConfig | undefined;
  let firefox: FirefoxStoreConfig | undefined;

  if (framework === "wxt") {
    const chromeBuild =
      pickScriptCommand(pm, scripts, ["zip:chrome", "zip", "build:chrome", "build"]) ??
      formatExecCommand(pm, "wxt zip");
    const edgeBuild =
      pickScriptCommand(pm, scripts, ["zip:edge", "build:edge", "zip:chrome", "zip", "build"]) ??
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

    edge = {
      enabled: true,
      artifactPath: ".output/*-chrome.zip",
      manifestPath: ".output/chrome-mv3/manifest.json",
      buildCommand: edgeBuild,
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
    const edgeBuild =
      pickScriptCommand(pm, scripts, ["build:edge", "build:chrome", "build"]) ??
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

    edge = {
      enabled: true,
      artifactPath: "dist",
      manifestPath: "dist/manifest.json",
      buildCommand: edgeBuild,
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
    const edgeBuild = pickScriptCommand(pm, scripts, ["build:edge", "build:chrome", "build"]);
    const firefoxBuild = pickScriptCommand(pm, scripts, ["build:firefox", "build"]);
    const hasBuild = chromeBuild !== undefined || firefoxBuild !== undefined;

    chrome = {
      enabled: true,
      artifactPath,
      manifestPath: resolvedManifestPath,
      ...(chromeBuild !== undefined ? { buildCommand: chromeBuild } : {}),
      publishTarget: "default",
    };

    edge = {
      enabled: true,
      artifactPath,
      manifestPath: resolvedManifestPath,
      ...(edgeBuild !== undefined ? { buildCommand: edgeBuild } : {}),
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

  const playBuild =
    pickScriptCommand(pm, scripts, ["bundle:android", "build:android"]) ??
    (android.gradlewPath !== undefined ? `${android.gradlewPath} bundleRelease` : undefined);
  const playArtifactPath = android.hasAndroidSubdir
    ? "android/app/build/outputs/bundle/release/*.aab"
    : android.detected
      ? "app/build/outputs/bundle/release/*.aab"
      : "build/*.aab";
  const play: PlayStoreConfig = {
    enabled: true,
    artifactPath: playArtifactPath,
    artifactType: "aab",
    ...(android.packageName !== undefined ? { packageName: android.packageName } : {}),
    track: "internal",
    releaseStatus: "completed",
    defaultLocale: "en-US",
    ...(playBuild !== undefined ? { buildCommand: playBuild } : {}),
  };

  const appleBuild = pickScriptCommand(pm, scripts, ["archive:ios", "build:ios"]);
  const appleArtifactPath = ios.hasIosSubdir ? "ios/build/*.ipa" : "build/*.ipa";
  const apple: AppleStoreConfig = {
    enabled: true,
    artifactPath: appleArtifactPath,
    platform: "IOS",
    ...(ios.bundleId !== undefined ? { bundleId: ios.bundleId } : {}),
    distribution: "appstore",
    defaultLocale: "en-US",
    ...(appleBuild !== undefined ? { buildCommand: appleBuild } : {}),
  };

  const githubArtifactPath =
    framework === "android"
      ? android.hasAndroidSubdir
        ? "android/app/build/outputs/apk/release/*.apk"
        : "app/build/outputs/apk/release/*.apk"
      : framework === "ios"
        ? appleArtifactPath
        : framework === "wxt"
          ? ".output/*.zip"
          : "dist/*.zip";
  const githubBuild = pickScriptCommand(pm, scripts, ["build"]);
  const githubRepo = detectGithubRepository(cwd, pkg);
  const github: GithubReleasesStoreConfig = {
    enabled: true,
    artifactPath: githubArtifactPath,
    ...(githubRepo !== undefined ? { owner: githubRepo.owner, repo: githubRepo.repo } : {}),
    tagPattern: "v${version}",
    releaseNamePattern: "v${version}",
    draft: false,
    prerelease: false,
    generateReleaseNotes: false,
    overwriteAssets: true,
    ...(githubBuild !== undefined ? { buildCommand: githubBuild } : {}),
  };

  return {
    ...(scopeTargetsStore(store, "chrome", framework) ? { chrome } : {}),
    ...(scopeTargetsStore(store, "edge", framework) ? { edge } : {}),
    ...(scopeTargetsStore(store, "firefox", framework) ? { firefox } : {}),
    ...(scopeTargetsStore(store, "play", framework) ? { play } : {}),
    ...(scopeTargetsStore(store, "apple", framework) ? { apple } : {}),
    ...(scopeTargetsStore(store, "github", framework) ? { github } : {}),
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
  const android = detectAndroidProject(cwd, detectedFiles);
  const ios = detectIosProject(cwd, detectedFiles);

  const scopeParts = store === "all" ? [] : store.split(",");
  const onlyPlayRequested = scopeParts.length === 1 && scopeParts[0] === "play";
  const onlyAppleRequested = scopeParts.length === 1 && scopeParts[0] === "apple";
  const onlyMobileRequested =
    scopeParts.length > 0 && scopeParts.every((part) => part === "play" || part === "apple");

  let framework: ProjectFramework;
  if (wxtConfig !== undefined || hasDependency(pkg, "wxt")) {
    framework = "wxt";
  } else if (
    viteConfig !== undefined ||
    VITE_EXTENSION_PACKAGES.some((dep) => hasDependency(pkg, dep))
  ) {
    framework = "vite";
  } else if (detectedManifest !== null) {
    framework = "mv3";
    if (
      detectedManifest.manifest.manifest_version !== undefined &&
      detectedManifest.manifest.manifest_version !== 3
    ) {
      warnings.push(
        `Detected ${detectedManifest.path} with manifest_version=${detectedManifest.manifest.manifest_version}; Chrome Web Store requires Manifest V3.`,
      );
    }
  } else if (android.detected && ios.detected) {
    framework = "mobile";
  } else if (android.detected) {
    framework = "android";
  } else if (ios.detected) {
    framework = "ios";
  } else if (onlyPlayRequested) {
    framework = "android";
  } else if (onlyAppleRequested) {
    framework = "ios";
  } else if (onlyMobileRequested) {
    framework = "mobile";
  } else {
    framework = "mv3";
    warnings.push(
      "No wxt.config.*, vite.config.*, manifest.json, Android, or iOS project files were found; defaulted to plain MV3 layout (manifest.json).",
    );
  }

  const rawName = pkg?.name ?? detectedManifest?.manifest.name ?? ios.projectName ?? basename(cwd);
  const name = rawName.trim().length > 0 ? rawName.trim() : "app-package";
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
      cwd,
      pkg,
      framework,
      pm: packageManager,
      scripts: pkg?.scripts,
      store,
      manifestPath: detectedManifest?.path,
      geckoAddonId,
      android,
      ios,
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

export const detectProject = detectExtensionProject;
