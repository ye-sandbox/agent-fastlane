import { z } from "zod";
import { AppleDistributionSchema, FirefoxChannelSchema } from "../config/schema.js";
import { CliEnvelopeSchema, StoreScopeSchema } from "../envelope.js";

const NonEmptyStringSchema = z.string().trim().min(1);

export const McpInitInputSchema = z
  .object({
    cwd: NonEmptyStringSchema.optional(),
    store: StoreScopeSchema.default("all"),
    dryRun: z.boolean().default(false),
    force: z.boolean().default(false),
    configPath: NonEmptyStringSchema.optional(),
  })
  .strict();

export type McpInitInput = z.infer<typeof McpInitInputSchema>;

export const McpPreflightInputSchema = z
  .object({
    cwd: NonEmptyStringSchema.optional(),
    store: StoreScopeSchema.default("all"),
    dryRun: z.boolean().default(false),
    configPath: NonEmptyStringSchema.optional(),
  })
  .strict();

export type McpPreflightInput = z.infer<typeof McpPreflightInputSchema>;

export const McpDeployInputSchema = z
  .object({
    cwd: NonEmptyStringSchema.optional(),
    store: StoreScopeSchema.default("all"),
    dryRun: z.boolean().default(false),
    publish: z.boolean().default(false),
    configPath: NonEmptyStringSchema.optional(),
    releaseNotes: NonEmptyStringSchema.optional(),
    approvalNotes: NonEmptyStringSchema.optional(),
    channel: FirefoxChannelSchema.optional(),
    track: NonEmptyStringSchema.optional(),
    distribution: AppleDistributionSchema.optional(),
    versionName: NonEmptyStringSchema.optional(),
    buildNumber: NonEmptyStringSchema.optional(),
    deployPercentage: z.number().gt(0).max(100).optional(),
  })
  .strict();

export type McpDeployInput = z.infer<typeof McpDeployInputSchema>;

export const McpStatusInputSchema = z
  .object({
    cwd: NonEmptyStringSchema.optional(),
    store: StoreScopeSchema.default("all"),
    configPath: NonEmptyStringSchema.optional(),
  })
  .strict();

export type McpStatusInput = z.infer<typeof McpStatusInputSchema>;

export const McpEnvelopeOutputSchema = CliEnvelopeSchema;

export const JsonRpcIdSchema = z.union([z.string(), z.number().int(), z.null()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema.optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const McpToolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export type McpToolCallParams = z.infer<typeof McpToolCallParamsSchema>;

export function zodToMcpJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
}
