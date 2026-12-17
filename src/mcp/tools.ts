import { type RunDeployOptions, runDeploy } from "../deploy/run.js";
import {
  type CliCommand,
  type CliEnvelope,
  createEnvelope,
  type LifecycleStage,
  type StoreScope,
  scrubString,
} from "../envelope.js";
import type { FetchLike } from "../http/client.js";
import { type RunInitOptions, runInit } from "../init/run.js";
import { type RunPreflightOptions, runPreflight } from "../preflight/run.js";
import { type RunStatusOptions, runStatus } from "../status/run.js";
import {
  McpDeployInputSchema,
  McpEnvelopeOutputSchema,
  McpInitInputSchema,
  McpPreflightInputSchema,
  McpStatusInputSchema,
  zodToMcpJsonSchema,
} from "./schemas.js";

export interface McpCoreHandlers {
  readonly runInit: (options: RunInitOptions) => CliEnvelope;
  readonly runPreflight: (options: RunPreflightOptions) => Promise<CliEnvelope>;
  readonly runDeploy: (options: RunDeployOptions) => Promise<CliEnvelope>;
  readonly runStatus: (options: RunStatusOptions) => Promise<CliEnvelope>;
}

export interface McpToolExecutionContext {
  readonly defaultCwd: string;
  readonly handlers: McpCoreHandlers;
  readonly fetchImpl?: FetchLike;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly structuredContent: CliEnvelope;
  readonly isError: boolean;
}

export class McpInvalidParamsError extends Error {
  constructor(message: string) {
    super(scrubString(message));
    this.name = "McpInvalidParamsError";
  }
}

export const DEFAULT_MCP_HANDLERS: McpCoreHandlers = {
  runInit,
  runPreflight,
  runDeploy,
  runStatus,
};

const SHARED_OUTPUT_SCHEMA = zodToMcpJsonSchema(McpEnvelopeOutputSchema);

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "fastlane_init",
    description:
      "Detect project layout (WXT, Vite, MV3, Android, iOS) and generate or preview agent-fastlane.config.json.",
    inputSchema: zodToMcpJsonSchema(McpInitInputSchema),
    outputSchema: SHARED_OUTPUT_SCHEMA,
  },
  {
    name: "fastlane_preflight",
    description:
      "Run quality gates, manifest/mobile artifact audits, Firefox source-archive audit, signing hygiene audit, and privacy policy URL probe.",
    inputSchema: zodToMcpJsonSchema(McpPreflightInputSchema),
    outputSchema: SHARED_OUTPUT_SCHEMA,
  },
  {
    name: "fastlane_deploy",
    description:
      "Upload or publish extension/mobile packages to Chrome Web Store, Firefox AMO, Google Play, and/or Apple App Store.",
    inputSchema: zodToMcpJsonSchema(McpDeployInputSchema),
    outputSchema: SHARED_OUTPUT_SCHEMA,
  },
  {
    name: "fastlane_status",
    description:
      "Fetch review and publication status across configured stores (Chrome Web Store, Firefox AMO, Google Play, Apple App Store).",
    inputSchema: zodToMcpJsonSchema(McpStatusInputSchema),
    outputSchema: SHARED_OUTPUT_SCHEMA,
  },
];

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "arguments";
      return `${path}: ${scrubString(issue.message)}`;
    })
    .join("; ");
}

function buildToolErrorEnvelope(params: {
  readonly command: CliCommand;
  readonly stage: LifecycleStage;
  readonly store: StoreScope;
  readonly error: unknown;
}): CliEnvelope {
  const rawMessage = params.error instanceof Error ? params.error.message : String(params.error);
  const safeMessage = scrubString(rawMessage);
  return createEnvelope({
    ok: false,
    command: params.command,
    store: params.store,
    stage: params.stage,
    status: "FAILED",
    actionRequired: "agent",
    errorCode: "MCP_TOOL_EXECUTION_ERROR",
    nextStep: `Inspect tool execution error and retry: ${safeMessage}`,
    details: {
      error: safeMessage,
    },
  });
}

function toToolCallResult(envelope: CliEnvelope): McpToolCallResult {
  const validated = createEnvelope(envelope);
  return {
    content: [{ type: "text", text: JSON.stringify(validated) }],
    structuredContent: validated,
    isError: !validated.ok,
  };
}

export async function invokeMcpTool(
  name: string,
  rawArguments: Record<string, unknown> | undefined,
  context: McpToolExecutionContext,
): Promise<McpToolCallResult> {
  const args = rawArguments ?? {};

  switch (name) {
    case "fastlane_init": {
      const parsed = McpInitInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new McpInvalidParamsError(
          `Invalid arguments for ${name}: ${formatZodIssues(parsed.error.issues)}`,
        );
      }
      const input = parsed.data;
      try {
        const envelope = context.handlers.runInit({
          cwd: input.cwd ?? context.defaultCwd,
          store: input.store,
          dryRun: input.dryRun,
          force: input.force,
          ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
        });
        return toToolCallResult(envelope);
      } catch (error) {
        return toToolCallResult(
          buildToolErrorEnvelope({
            command: "init",
            stage: "config",
            store: input.store,
            error,
          }),
        );
      }
    }

    case "fastlane_preflight": {
      const parsed = McpPreflightInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new McpInvalidParamsError(
          `Invalid arguments for ${name}: ${formatZodIssues(parsed.error.issues)}`,
        );
      }
      const input = parsed.data;
      try {
        const envelope = await context.handlers.runPreflight({
          cwd: input.cwd ?? context.defaultCwd,
          store: input.store,
          dryRun: input.dryRun,
          ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
          ...(context.fetchImpl !== undefined ? { fetchImpl: context.fetchImpl } : {}),
          ...(context.env !== undefined ? { env: context.env } : {}),
        });
        return toToolCallResult(envelope);
      } catch (error) {
        return toToolCallResult(
          buildToolErrorEnvelope({
            command: "preflight",
            stage: "preflight",
            store: input.store,
            error,
          }),
        );
      }
    }

    case "fastlane_deploy": {
      const parsed = McpDeployInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new McpInvalidParamsError(
          `Invalid arguments for ${name}: ${formatZodIssues(parsed.error.issues)}`,
        );
      }
      const input = parsed.data;
      try {
        const envelope = await context.handlers.runDeploy({
          cwd: input.cwd ?? context.defaultCwd,
          store: input.store,
          dryRun: input.dryRun,
          publish: input.publish,
          ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
          ...(input.releaseNotes !== undefined ? { releaseNotes: input.releaseNotes } : {}),
          ...(input.approvalNotes !== undefined ? { approvalNotes: input.approvalNotes } : {}),
          ...(input.channel !== undefined ? { channel: input.channel } : {}),
          ...(input.track !== undefined ? { track: input.track } : {}),
          ...(input.distribution !== undefined ? { distribution: input.distribution } : {}),
          ...(input.versionName !== undefined ? { versionName: input.versionName } : {}),
          ...(input.buildNumber !== undefined ? { buildNumber: input.buildNumber } : {}),
          ...(input.deployPercentage !== undefined
            ? { deployPercentage: input.deployPercentage }
            : {}),
          ...(context.fetchImpl !== undefined ? { fetchImpl: context.fetchImpl } : {}),
          ...(context.env !== undefined ? { env: context.env } : {}),
        });
        return toToolCallResult(envelope);
      } catch (error) {
        return toToolCallResult(
          buildToolErrorEnvelope({
            command: "deploy",
            stage: "upload",
            store: input.store,
            error,
          }),
        );
      }
    }

    case "fastlane_status": {
      const parsed = McpStatusInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new McpInvalidParamsError(
          `Invalid arguments for ${name}: ${formatZodIssues(parsed.error.issues)}`,
        );
      }
      const input = parsed.data;
      try {
        const envelope = await context.handlers.runStatus({
          cwd: input.cwd ?? context.defaultCwd,
          store: input.store,
          ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
          ...(context.fetchImpl !== undefined ? { fetchImpl: context.fetchImpl } : {}),
          ...(context.env !== undefined ? { env: context.env } : {}),
        });
        return toToolCallResult(envelope);
      } catch (error) {
        return toToolCallResult(
          buildToolErrorEnvelope({
            command: "status",
            stage: "status",
            store: input.store,
            error,
          }),
        );
      }
    }

    default:
      throw new McpInvalidParamsError(`Unknown tool: ${scrubString(name)}`);
  }
}
