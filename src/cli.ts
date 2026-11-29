#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type CliCommand,
  CliCommandSchema,
  type CliEnvelope,
  createEnvelope,
  formatEnvelopeJson,
  type LifecycleStage,
  type StoreScope,
} from "./envelope.js";
import { runInit } from "./init/run.js";
import { runPreflight } from "./preflight/run.js";
import { readPackageVersion } from "./version.js";

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface ParsedCommandOptions {
  readonly command: CliCommand;
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly store: StoreScope;
  readonly configPath: string | undefined;
  readonly releaseNotes: string | undefined;
  readonly approvalNotes: string | undefined;
}

export type CliParseResult =
  | { readonly kind: "help"; readonly json: boolean }
  | { readonly kind: "version"; readonly json: boolean }
  | { readonly kind: "command"; readonly options: ParsedCommandOptions }
  | {
      readonly kind: "error";
      readonly json: boolean;
      readonly command: CliCommand;
      readonly errorCode: string;
      readonly message: string;
      readonly nextStep: string;
    };

const COMMAND_DEFAULT_STAGE: Record<CliCommand, LifecycleStage> = {
  init: "config",
  preflight: "preflight",
  deploy: "upload",
  status: "status",
};

export function renderHelpText(version: string): string {
  return [
    `agent-fastlane (afl) v${version}`,
    "AI-first CLI for automated web extension validation, packaging, and store submissions.",
    "",
    "Usage:",
    "  agent-fastlane <command> [options]",
    "  afl <command> [options]",
    "",
    "Commands:",
    "  init       Detect WXT/Vite/MV3 setup and generate agent-fastlane.config.json",
    "  preflight  Run quality gates, manifest audit, source-code.zip check, and privacy URL probe",
    "  deploy     Upload or publish extension packages to Chrome Web Store and/or Firefox AMO",
    "  status     Check review and publication status across configured stores",
    "",
    "Options:",
    "  --json                    Emit deterministic single-line JSON envelope on stdout",
    "  --stores <list>           Target stores: chrome, firefox, or chrome,firefox (default: all)",
    "  --config <path>           Path to agent-fastlane.config.json",
    "  --dry-run                 Validate and package without writing or publishing side effects",
    "  --force                   Overwrite existing agent-fastlane.config.json during init",
    "  --release-notes <text>    Release notes payload for store submission",
    "  --approval-notes <text>   Reviewer approval notes (e.g. Firefox AMO review instructions)",
    "  -h, --help                Show this help text",
    "  -v, --version             Show CLI version",
  ].join("\n");
}

function parseStoreScope(raw: string | undefined): StoreScope | null {
  if (raw === undefined || raw.trim() === "" || raw.trim().toLowerCase() === "all") {
    return "all";
  }
  const parts = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    return null;
  }

  const unique = new Set(parts);
  for (const part of unique) {
    if (part !== "chrome" && part !== "firefox") {
      return null;
    }
  }

  if (unique.size === 2) {
    return "all";
  }
  return unique.has("chrome") ? "chrome" : "firefox";
}

export function parseCliArgs(argv: readonly string[]): CliParseResult {
  const jsonRequested = argv.includes("--json");

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        config: { type: "string" },
        stores: { type: "string" },
        "release-notes": { type: "string" },
        "approval-notes": { type: "string" },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid CLI arguments.";
    return {
      kind: "error",
      json: jsonRequested,
      command: "init",
      errorCode: "INVALID_ARGUMENTS",
      message,
      nextStep: "Run `agent-fastlane --help` to inspect supported commands and flags.",
    };
  }

  const json = Boolean(parsed.values.json);
  if (parsed.values.version) {
    return { kind: "version", json };
  }
  if (parsed.values.help || parsed.positionals.length === 0) {
    return { kind: "help", json };
  }

  const rawCommand = parsed.positionals[0];
  const commandResult = CliCommandSchema.safeParse(rawCommand);
  if (!commandResult.success) {
    return {
      kind: "error",
      json,
      command: "init",
      errorCode: "UNKNOWN_COMMAND",
      message: `Unknown command "${rawCommand ?? ""}". Expected one of: init, preflight, deploy, status.`,
      nextStep: "Invoke one of: init, preflight, deploy, status (or pass --help).",
    };
  }

  if (parsed.positionals.length > 1) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "UNEXPECTED_POSITIONAL_ARGUMENTS",
      message: `Unexpected extra arguments: ${parsed.positionals.slice(1).join(" ")}.`,
      nextStep: "Pass options as flags (e.g. --stores chrome,firefox --dry-run --json).",
    };
  }

  const rawStores = typeof parsed.values.stores === "string" ? parsed.values.stores : undefined;
  const store = parseStoreScope(rawStores);
  if (store === null) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_STORE_SCOPE",
      message: `Invalid --stores value "${rawStores ?? ""}". Expected chrome, firefox, chrome,firefox, or all.`,
      nextStep: "Set --stores to chrome, firefox, chrome,firefox, or all.",
    };
  }

  return {
    kind: "command",
    options: {
      command: commandResult.data,
      json,
      dryRun: Boolean(parsed.values["dry-run"]),
      force: Boolean(parsed.values.force),
      store,
      configPath: typeof parsed.values.config === "string" ? parsed.values.config : undefined,
      releaseNotes:
        typeof parsed.values["release-notes"] === "string"
          ? parsed.values["release-notes"]
          : undefined,
      approvalNotes:
        typeof parsed.values["approval-notes"] === "string"
          ? parsed.values["approval-notes"]
          : undefined,
    },
  };
}

function emitEnvelope(envelope: CliEnvelope, json: boolean, io: CliIo): void {
  if (json) {
    io.stdout(`${formatEnvelopeJson(envelope)}\n`);
    return;
  }

  if (envelope.ok) {
    const configPath =
      typeof envelope.details.configPath === "string" ? envelope.details.configPath : undefined;
    const framework =
      typeof envelope.details.framework === "string" ? envelope.details.framework : undefined;
    const header =
      framework !== undefined && configPath !== undefined
        ? `[${envelope.status}] Detected ${framework} project (${configPath})`
        : `[${envelope.status}] ${envelope.command} completed`;
    io.stdout(`${header}\n`);
    if (Array.isArray(envelope.details.warnings)) {
      for (const warning of envelope.details.warnings) {
        if (typeof warning === "string") {
          io.stdout(`Warning: ${warning}\n`);
        }
      }
    }
    if (envelope.nextStep !== null) {
      io.stdout(`Next step: ${envelope.nextStep}\n`);
    }
    return;
  }

  const detailMessage =
    typeof envelope.details.message === "string" ? envelope.details.message : undefined;
  const summary = detailMessage ?? envelope.nextStep ?? envelope.status;
  const codePrefix = envelope.errorCode !== null ? ` [${envelope.errorCode}]` : "";
  io.stderr(`Error${codePrefix}: ${summary}\n`);
  if (detailMessage !== undefined && envelope.nextStep !== null) {
    io.stderr(`Next step: ${envelope.nextStep}\n`);
  }
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  },
  version: string = readPackageVersion(),
  cwd: string = process.cwd(),
): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.kind === "version") {
    if (parsed.json) {
      io.stdout(`${JSON.stringify({ ok: true, version })}\n`);
    } else {
      io.stdout(`${version}\n`);
    }
    return 0;
  }

  if (parsed.kind === "help") {
    if (parsed.json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          version,
          commands: ["init", "preflight", "deploy", "status"],
        })}\n`,
      );
    } else {
      io.stdout(`${renderHelpText(version)}\n`);
    }
    return 0;
  }

  if (parsed.kind === "error") {
    const envelope = createEnvelope({
      ok: false,
      command: parsed.command,
      store: "all",
      stage: COMMAND_DEFAULT_STAGE[parsed.command],
      status: "FAILED",
      actionRequired: "agent",
      errorCode: parsed.errorCode,
      nextStep: parsed.nextStep,
      details: {
        message: parsed.message,
      },
    });
    emitEnvelope(envelope, parsed.json, io);
    return 1;
  }

  const { options } = parsed;

  if (options.command === "init") {
    const envelope = runInit({
      cwd,
      store: options.store,
      dryRun: options.dryRun,
      force: options.force,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  if (options.command === "preflight") {
    const envelope = await runPreflight({
      cwd,
      store: options.store,
      dryRun: options.dryRun,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  const envelope = createEnvelope({
    ok: false,
    command: options.command,
    store: options.store,
    stage: COMMAND_DEFAULT_STAGE[options.command],
    status: "NOT_IMPLEMENTED",
    actionRequired: "agent",
    errorCode: "COMMAND_NOT_IMPLEMENTED",
    nextStep: `Command "${options.command}" is scaffolded and scheduled for implementation in the upcoming roadmap task.`,
    details: {
      dryRun: options.dryRun,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    },
  });

  if (options.json) {
    io.stdout(`${formatEnvelopeJson(envelope)}\n`);
  } else {
    io.stderr(`[${envelope.status}] ${envelope.nextStep ?? ""}\n`);
  }
  return 1;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
