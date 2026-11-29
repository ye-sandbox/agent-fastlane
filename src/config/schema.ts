import { z } from "zod";

export const CONFIG_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CONFIG_FILENAME = "agent-fastlane.config.json";

export const ProjectFrameworkSchema = z.enum(["wxt", "vite", "mv3"]);
export type ProjectFramework = z.infer<typeof ProjectFrameworkSchema>;

export const PackageManagerSchema = z.enum(["pnpm", "npm", "yarn", "bun"]);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const ChromePublishTargetSchema = z.enum(["default", "trustedTesters"]);
export type ChromePublishTarget = z.infer<typeof ChromePublishTargetSchema>;

export const FirefoxChannelSchema = z.enum(["listed", "unlisted"]);
export type FirefoxChannel = z.infer<typeof FirefoxChannelSchema>;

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

export const StoresConfigSchema = z
  .object({
    chrome: ChromeStoreConfigSchema.optional(),
    firefox: FirefoxStoreConfigSchema.optional(),
  })
  .strict()
  .refine((stores) => stores.chrome !== undefined || stores.firefox !== undefined, {
    message: "At least one store target (chrome or firefox) must be configured.",
  });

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
