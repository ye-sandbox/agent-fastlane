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

const NonEmptyStringSchema = z.string().trim().min(1);

const HttpUrlSchema = z.url({ protocol: /^https?$/ });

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
    buildCommand: NonEmptyStringSchema.optional(),
  })
  .strict();

export type AppleStoreConfig = z.infer<typeof AppleStoreConfigSchema>;

export const StoresConfigSchema = z
  .object({
    chrome: ChromeStoreConfigSchema.optional(),
    edge: EdgeStoreConfigSchema.optional(),
    firefox: FirefoxStoreConfigSchema.optional(),
    play: PlayStoreConfigSchema.optional(),
    apple: AppleStoreConfigSchema.optional(),
  })
  .strict()
  .refine(
    (stores) =>
      stores.chrome !== undefined ||
      stores.edge !== undefined ||
      stores.firefox !== undefined ||
      stores.play !== undefined ||
      stores.apple !== undefined,
    {
      message:
        "At least one store target (chrome, edge, firefox, play, or apple) must be configured.",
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
  })
  .strict();

export type AgentFastlaneConfig = z.infer<typeof AgentFastlaneConfigSchema>;
