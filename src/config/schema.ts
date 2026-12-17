import { z } from "zod";

export const CONFIG_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CONFIG_FILENAME = "agent-fastlane.config.json";

export const ProjectFrameworkSchema = z.enum(["wxt", "vite", "mv3", "android", "ios", "mobile"]);
export type ProjectFramework = z.infer<typeof ProjectFrameworkSchema>;

export const PackageManagerSchema = z.enum(["pnpm", "npm", "yarn", "bun"]);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const ChromePublishTargetSchema = z.enum(["default", "trustedTesters"]);
export type ChromePublishTarget = z.infer<typeof ChromePublishTargetSchema>;

export const FirefoxChannelSchema = z.enum(["listed", "unlisted"]);
export type FirefoxChannel = z.infer<typeof FirefoxChannelSchema>;

export const PlayArtifactTypeSchema = z.enum(["aab", "apk"]);
export type PlayArtifactType = z.infer<typeof PlayArtifactTypeSchema>;

export const PLAY_STANDARD_TRACKS = ["internal", "alpha", "beta", "production"] as const;

export const PlayReleaseStatusSchema = z.enum(["draft", "inProgress", "halted", "completed"]);
export type PlayReleaseStatus = z.infer<typeof PlayReleaseStatusSchema>;

export const ApplePlatformSchema = z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]);
export type ApplePlatform = z.infer<typeof ApplePlatformSchema>;

export const AppleDistributionSchema = z.enum(["testflight", "appstore"]);
export type AppleDistribution = z.infer<typeof AppleDistributionSchema>;

export const ScreenshotPresetSchema = z.enum([
  "chrome-store",
  "chrome-small",
  "firefox-amo",
  "play-phone",
  "apple-iphone-67",
  "apple-ipad-13",
]);
export type ScreenshotPreset = z.infer<typeof ScreenshotPresetSchema>;

export const ScreenshotTransportSchema = z.enum(["auto", "cdp", "playwright", "agent-browser"]);
export type ScreenshotTransportMode = z.infer<typeof ScreenshotTransportSchema>;

const NonEmptyStringSchema = z.string().trim().min(1);

const HttpUrlSchema = z.url({ protocol: /^https?$/ });

export const ScreenshotViewportSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    deviceScaleFactor: z.number().positive().max(4).default(1),
  })
  .strict();
export type ScreenshotViewport = z.infer<typeof ScreenshotViewportSchema>;

export const ScreenshotStepSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("click"),
      selector: NonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("type"),
      selector: NonEmptyStringSchema,
      text: z.string(),
    })
    .strict(),
  z
    .object({
      action: z.literal("wait"),
      ms: z.number().int().nonnegative().max(30_000),
    })
    .strict(),
  z
    .object({
      action: z.literal("waitForSelector"),
      selector: NonEmptyStringSchema,
      timeoutMs: z.number().int().positive().max(30_000).optional(),
    })
    .strict(),
]);
export type ScreenshotStep = z.infer<typeof ScreenshotStepSchema>;

export const ScreenshotScenarioSchema = z
  .object({
    name: NonEmptyStringSchema,
    url: HttpUrlSchema.optional(),
    extensionPath: NonEmptyStringSchema.optional(),
    preset: ScreenshotPresetSchema.optional(),
    viewport: ScreenshotViewportSchema.optional(),
    waitForSelector: NonEmptyStringSchema.optional(),
    delayMs: z.number().int().nonnegative().max(30_000).optional(),
    fullPage: z.boolean().default(false),
    steps: z.array(ScreenshotStepSchema).optional(),
  })
  .strict()
  .refine((scenario) => scenario.url !== undefined || scenario.extensionPath !== undefined, {
    message: "Screenshot scenario must specify either `url` or `extensionPath`.",
  });
export type ScreenshotScenario = z.infer<typeof ScreenshotScenarioSchema>;

export const ScreenshotsConfigSchema = z
  .object({
    outputDir: NonEmptyStringSchema.default(".agent-fastlane/screenshots"),
    preset: ScreenshotPresetSchema.default("chrome-store"),
    viewport: ScreenshotViewportSchema.optional(),
    extensionDir: NonEmptyStringSchema.optional(),
    scenarios: z.array(ScreenshotScenarioSchema).min(1),
  })
  .strict();
export type ScreenshotsConfig = z.infer<typeof ScreenshotsConfigSchema>;

export const QualityGatesSchema = z
  .object({
    typecheck: NonEmptyStringSchema.optional(),
    lint: NonEmptyStringSchema.optional(),
    test: NonEmptyStringSchema.optional(),
    build: NonEmptyStringSchema.optional(),
  })
  .strict();

export type QualityGates = z.infer<typeof QualityGatesSchema>;

export const ChromeStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    manifestPath: NonEmptyStringSchema,
    buildCommand: NonEmptyStringSchema.optional(),
    publisherId: NonEmptyStringSchema.optional(),
    extensionId: NonEmptyStringSchema.optional(),
    publishTarget: ChromePublishTargetSchema.default("default"),
  })
  .strict();

export type ChromeStoreConfig = z.infer<typeof ChromeStoreConfigSchema>;

export const EdgeStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    manifestPath: NonEmptyStringSchema,
    buildCommand: NonEmptyStringSchema.optional(),
    productId: NonEmptyStringSchema.optional(),
    notes: NonEmptyStringSchema.optional(),
  })
  .strict();

export type EdgeStoreConfig = z.infer<typeof EdgeStoreConfigSchema>;

export const FirefoxStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    manifestPath: NonEmptyStringSchema,
    buildCommand: NonEmptyStringSchema.optional(),
    addonId: NonEmptyStringSchema.optional(),
    channel: FirefoxChannelSchema.default("listed"),
    requiresSourceArchive: z.boolean().default(true),
    sourceArchivePath: NonEmptyStringSchema.optional(),
  })
  .strict();

export type FirefoxStoreConfig = z.infer<typeof FirefoxStoreConfigSchema>;

export const PlayStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    artifactType: PlayArtifactTypeSchema.default("aab"),
    packageName: NonEmptyStringSchema.optional(),
    track: NonEmptyStringSchema.default("internal"),
    releaseStatus: PlayReleaseStatusSchema.default("completed"),
    defaultLocale: NonEmptyStringSchema.default("en-US"),
    metadataDir: NonEmptyStringSchema.optional(),
    buildCommand: NonEmptyStringSchema.optional(),
  })
  .strict();

export type PlayStoreConfig = z.infer<typeof PlayStoreConfigSchema>;

export const AppleStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    platform: ApplePlatformSchema.default("IOS"),
    bundleId: NonEmptyStringSchema.optional(),
    appId: NonEmptyStringSchema.optional(),
    distribution: AppleDistributionSchema.default("appstore"),
    defaultLocale: NonEmptyStringSchema.default("en-US"),
    betaGroupIds: z.array(NonEmptyStringSchema).optional(),
    metadataDir: NonEmptyStringSchema.optional(),
    buildCommand: NonEmptyStringSchema.optional(),
  })
  .strict();

export type AppleStoreConfig = z.infer<typeof AppleStoreConfigSchema>;

export const GithubReleasesStoreConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    artifactPath: NonEmptyStringSchema,
    artifactPaths: z.array(NonEmptyStringSchema).optional(),
    owner: NonEmptyStringSchema.optional(),
    repo: NonEmptyStringSchema.optional(),
    tagPattern: NonEmptyStringSchema.default("v${version}"),
    releaseNamePattern: NonEmptyStringSchema.default("v${version}"),
    targetCommitish: NonEmptyStringSchema.optional(),
    draft: z.boolean().default(false),
    prerelease: z.boolean().default(false),
    generateReleaseNotes: z.boolean().default(false),
    overwriteAssets: z.boolean().default(true),
    buildCommand: NonEmptyStringSchema.optional(),
  })
  .strict();

export type GithubReleasesStoreConfig = z.infer<typeof GithubReleasesStoreConfigSchema>;

export const StoresConfigSchema = z
  .object({
    chrome: ChromeStoreConfigSchema.optional(),
    edge: EdgeStoreConfigSchema.optional(),
    firefox: FirefoxStoreConfigSchema.optional(),
    play: PlayStoreConfigSchema.optional(),
    apple: AppleStoreConfigSchema.optional(),
    github: GithubReleasesStoreConfigSchema.optional(),
  })
  .strict()
  .refine(
    (stores) =>
      stores.chrome !== undefined ||
      stores.edge !== undefined ||
      stores.firefox !== undefined ||
      stores.play !== undefined ||
      stores.apple !== undefined ||
      stores.github !== undefined,
    {
      message:
        "At least one store target (chrome, edge, firefox, play, apple, or github) must be configured.",
    },
  );

export type StoresConfig = z.infer<typeof StoresConfigSchema>;

export const AgentFastlaneConfigSchema = z
  .object({
    schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
    name: NonEmptyStringSchema,
    framework: ProjectFrameworkSchema,
    packageManager: PackageManagerSchema,
    privacyPolicyUrl: HttpUrlSchema.optional(),
    qualityGates: QualityGatesSchema.default({}),
    stores: StoresConfigSchema,
    screenshots: ScreenshotsConfigSchema.optional(),
  })
  .strict();

export type AgentFastlaneConfig = z.infer<typeof AgentFastlaneConfigSchema>;
