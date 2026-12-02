import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveConfigPath } from "../config/load.js";
import { type CliEnvelope, createEnvelope, type StoreScope } from "../envelope.js";
import { detectExtensionProject } from "./detect.js";

export interface RunInitOptions {
  readonly cwd: string;
  readonly store: StoreScope;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly configPath?: string;
}

export function runInit(options: RunInitOptions): CliEnvelope {
  const targetConfigPath = resolveConfigPath({
    cwd: options.cwd,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  const alreadyExists = existsSync(targetConfigPath);

  if (!options.dryRun && alreadyExists && !options.force) {
    return createEnvelope({
      ok: false,
      command: "init",
      store: options.store,
      stage: "config",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CONFIG_ALREADY_EXISTS",
      nextStep:
        "Pass --force to overwrite the existing agent-fastlane.config.json, --dry-run to preview detection, or --config <path> to write elsewhere.",
      details: {
        dryRun: false,
        written: false,
        alreadyExists: true,
        configPath: targetConfigPath,
      },
    });
  }

  const detection = detectExtensionProject(options.cwd, options.store);
  const warnings = [...detection.warnings];
  if (options.dryRun && alreadyExists && !options.force) {
    warnings.push(
      "Target config file already exists; pass --force when running without --dry-run to overwrite it.",
    );
  }

  if (options.dryRun) {
    return createEnvelope({
      ok: true,
      command: "init",
      store: options.store,
      stage: "config",
      status: "DRY_RUN_OK",
      actionRequired: "none",
      errorCode: null,
      nextStep: alreadyExists
        ? "Re-run `agent-fastlane init --force` to overwrite the existing configuration."
        : "Re-run `agent-fastlane init` without --dry-run to write agent-fastlane.config.json.",
      details: {
        dryRun: true,
        written: false,
        alreadyExists,
        configPath: targetConfigPath,
        framework: detection.framework,
        packageManager: detection.packageManager,
        detectedFiles: detection.detectedFiles,
        warnings,
        config: detection.config,
      },
    });
  }

  try {
    mkdirSync(dirname(targetConfigPath), { recursive: true });
    writeFileSync(targetConfigPath, `${JSON.stringify(detection.config, null, 2)}\n`, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to write configuration file.";
    return createEnvelope({
      ok: false,
      command: "init",
      store: options.store,
      stage: "config",
      status: "FAILED",
      actionRequired: "human",
      errorCode: "CONFIG_WRITE_ERROR",
      nextStep: "Verify directory permissions and disk space for the target configuration path.",
      details: {
        dryRun: false,
        written: false,
        configPath: targetConfigPath,
        message,
      },
    });
  }

  return createEnvelope({
    ok: true,
    command: "init",
    store: options.store,
    stage: "config",
    status: "READY",
    actionRequired: "none",
    errorCode: null,
    nextStep:
      "Review generated agent-fastlane.config.json, configure CWS_* / AMO_* / PLAY_* / ASC_* secrets in .env (gitignored), and run `agent-fastlane preflight --json`.",
    details: {
      dryRun: false,
      written: true,
      overwritten: alreadyExists,
      configPath: targetConfigPath,
      framework: detection.framework,
      packageManager: detection.packageManager,
      detectedFiles: detection.detectedFiles,
      warnings,
      config: detection.config,
    },
  });
}
