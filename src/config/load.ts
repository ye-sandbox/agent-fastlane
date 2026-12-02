import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scrubString } from "../envelope.js";
import {
  type AgentFastlaneConfig,
  AgentFastlaneConfigSchema,
  DEFAULT_CONFIG_FILENAME,
} from "./schema.js";

export interface ConfigValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type LoadConfigErrorCode =
  | "CONFIG_NOT_FOUND"
  | "CONFIG_PARSE_ERROR"
  | "CONFIG_VALIDATION_ERROR";

export type LoadConfigResult =
  | {
      readonly ok: true;
      readonly configPath: string;
      readonly config: AgentFastlaneConfig;
    }
  | {
      readonly ok: false;
      readonly configPath: string;
      readonly errorCode: LoadConfigErrorCode;
      readonly message: string;
      readonly nextStep: string;
      readonly issues: readonly ConfigValidationIssue[];
    };

export interface LoadConfigOptions {
  readonly cwd?: string;
  readonly configPath?: string;
}

export function resolveConfigPath(options: LoadConfigOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  if (options.configPath !== undefined) {
    return resolve(cwd, options.configPath);
  }
  return resolve(cwd, DEFAULT_CONFIG_FILENAME);
}

export function loadConfig(options: LoadConfigOptions = {}): LoadConfigResult {
  const configPath = resolveConfigPath(options);

  if (!existsSync(configPath)) {
    return {
      ok: false,
      configPath,
      errorCode: "CONFIG_NOT_FOUND",
      message: `Configuration file not found at "${configPath}".`,
      nextStep:
        "Run `agent-fastlane init` to generate agent-fastlane.config.json, or pass --config <path>.",
      issues: [],
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Unable to read file.";
    return {
      ok: false,
      configPath,
      errorCode: "CONFIG_PARSE_ERROR",
      message: `Failed to read configuration file "${configPath}": ${reason}`,
      nextStep: "Verify file permissions and path for agent-fastlane.config.json.",
      issues: [],
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Malformed JSON.";
    return {
      ok: false,
      configPath,
      errorCode: "CONFIG_PARSE_ERROR",
      message: `Invalid JSON in "${configPath}": ${reason}`,
      nextStep:
        "Fix the JSON syntax error in agent-fastlane.config.json or regenerate it with `agent-fastlane init --force`.",
      issues: [],
    };
  }

  const parsed = AgentFastlaneConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    const issues: ConfigValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : "$",
      message: scrubString(issue.message),
    }));
    return {
      ok: false,
      configPath,
      errorCode: "CONFIG_VALIDATION_ERROR",
      message: `Configuration at "${configPath}" failed schema validation (${issues.length} issue${issues.length === 1 ? "" : "s"}).`,
      nextStep:
        "Fix the reported fields in agent-fastlane.config.json. Never store credentials or secrets in the config file; place CWS_*, AMO_*, PLAY_*, and ASC_* secrets in .env.",
      issues,
    };
  }

  return {
    ok: true,
    configPath,
    config: parsed.data,
  };
}
