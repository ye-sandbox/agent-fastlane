#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runBrowser } from "./browser/run.js";
import {
  type AppleDistribution,
  AppleDistributionSchema,
  type FirefoxChannel,
  FirefoxChannelSchema,
  type ScreenshotPreset,
  ScreenshotPresetSchema,
  type ScreenshotTransportMode,
  ScreenshotTransportSchema,
  type ScreenshotViewport,
} from "./config/schema.js";
import { runDeploy } from "./deploy/run.js";
import {
  type CliCommand,
  CliCommandSchema,
  type CliEnvelope,
  createEnvelope,
  formatEnvelopeJson,
  type LifecycleStage,
  type StoreScope,
  type TargetStore,
  TargetStoreSchema,
} from "./envelope.js";
import { runInit } from "./init/run.js";
import { runMetadata } from "./metadata/run.js";
import { runPreflight } from "./preflight/run.js";
import { parseViewportString, runScreenshots } from "./screenshots/index.js";
import { runSkill } from "./skill/run.js";
import { runStatus } from "./status/run.js";
import { readPackageVersion } from "./version.js";

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface ParsedCommandOptions {
  readonly command: CliCommand;
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly publish: boolean;
  readonly syncMetadata: boolean;
  readonly force: boolean;
  readonly store: StoreScope;
  readonly configPath: string | undefined;
  readonly releaseNotes: string | undefined;
  readonly approvalNotes: string | undefined;
  readonly channel: FirefoxChannel | undefined;
  readonly deployPercentage: number | undefined;
  readonly track: string | undefined;
  readonly distribution: AppleDistribution | undefined;
  readonly versionName: string | undefined;
  readonly buildNumber: string | undefined;
  readonly tag: string | undefined;
  readonly subcommand: string | undefined;
  readonly url: string | undefined;
  readonly cdpPort: number | undefined;
  readonly vncPort: number | undefined;
  readonly novncPort: number | undefined;
  readonly targetDir: string | undefined;
  readonly outputDir: string | undefined;
  readonly preset: ScreenshotPreset | undefined;
  readonly viewport: ScreenshotViewport | undefined;
  readonly transport: ScreenshotTransportMode | undefined;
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
  metadata: "metadata",
  deploy: "upload",
  status: "status",
  skill: "skill",
  browser: "browser",
  screenshots: "screenshots",
};

export function renderHelpText(version: string): string {
  return [
    `agent-fastlane (afl) v${version}`,
    "AI-first CLI for automated validation, packaging, and store submissions (Chrome, Firefox, Google Play, Apple App Store).",
    "",
    "Usage:",
    "  agent-fastlane <command> [options]",
    "  afl <command> [options]",
    "",
    "Commands:",
    "  init       Detect project layout and generate agent-fastlane.config.json",
    "  preflight  Run quality gates, manifest/mobile artifact audit, source archive check, and privacy URL probe",
    "  metadata   Validate and sync per-locale store metadata & screenshots (play, apple)",
    "  deploy     Upload or publish packages to Chrome Web Store, Edge Add-ons, Firefox AMO, Google Play, Apple App Store, and/or GitHub Releases",
    "  status     Check review and publication status across configured stores",
    "  skill      Inspect or symlink the bundled agent-fastlane SKILL.md (path | show | install)",
    "  browser    Manage real Chrome + headless VNC/CDP session for store login (start | stop | status)",
    "  screenshots Capture 1280x800 (or store-preset) listing screenshots via CDP/Playwright/agent-browser",
    "",
    "Options:",
    "  --json                        Emit deterministic single-line JSON envelope on stdout",
    "  --stores <list>               Target stores: chrome, edge, firefox, play, apple, github, comma lists, or all (default: all)",
    "  --config <path>               Path to agent-fastlane.config.json",
    "  --dry-run                     Validate and preview without writing or publishing side effects",
    "  --publish                     Explicitly submit uploaded packages for store publication",
    "  --sync-metadata               Sync per-locale store metadata & screenshots during deploy",
    "  --force                       Overwrite existing agent-fastlane.config.json during init",
    "  --channel <listed|unlisted>   Override Firefox AMO distribution channel",
    "  --track <name>                Override Google Play track (internal, alpha, beta, production, or custom)",
    "  --distribution <mode>         Apple distribution target: testflight or appstore",
    "  --version-name <version>      App version string (e.g. 1.2.3 for Apple CFBundleShortVersionString / Play release name / GitHub tag)",
    "  --build-number <build>        Apple CFBundleVersion build number for App Store Connect uploads",
    "  --tag <tag>                   Explicit GitHub Release tag override (e.g. v1.2.3)",
    "  --deploy-percentage <1-100>   Staged rollout percentage for Chrome Web Store or Google Play",
    "  --release-notes <text>        Release notes payload for store submission",
    "  --approval-notes <text>       Reviewer approval notes (e.g. Firefox AMO / Apple App Review instructions)",
    "  --url <url>                   Target URL for `browser start` (default: https://play.google.com/console)",
    "  --cdp-port <port>             Remote debugging port for `browser start` (default: 9222)",
    "  --vnc-port <port>             VNC port for headless `browser start` (default: 5900)",
    "  --novnc-port <port>           noVNC HTTP port for headless `browser start` (default: 6080)",
    "  --target <dir>                Target skills directory for `skill install`",
    "  --output-dir <dir>            Output directory for `screenshots` (default: .agent-fastlane/screenshots)",
    "  --preset <name>               Viewport preset for `screenshots` (default: chrome-store)",
    "  --viewport <WxH>              Custom viewport dimensions for `screenshots` (e.g. 1280x800)",
    "  --transport <mode>            Screenshot backend: auto, cdp, playwright, or agent-browser",
    "  -h, --help                    Show this help text",
    "  -v, --version                 Show CLI version",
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

  const validSet = new Set<string>(TargetStoreSchema.options);
  const unique = new Set<TargetStore>();
  for (const part of parts) {
    if (!validSet.has(part)) {
      return null;
    }
    unique.add(part as TargetStore);
  }

  if (unique.size === TargetStoreSchema.options.length) {
    return "all";
  }

  const ordered = TargetStoreSchema.options.filter((store) => unique.has(store));
  return ordered.join(",");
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
        publish: { type: "boolean", default: false },
        "sync-metadata": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        config: { type: "string" },
        stores: { type: "string" },
        channel: { type: "string" },
        track: { type: "string" },
        distribution: { type: "string" },
        "version-name": { type: "string" },
        "build-number": { type: "string" },
        tag: { type: "string" },
        "deploy-percentage": { type: "string" },
        "release-notes": { type: "string" },
        "approval-notes": { type: "string" },
        url: { type: "string" },
        "cdp-port": { type: "string" },
        "vnc-port": { type: "string" },
        "novnc-port": { type: "string" },
        target: { type: "string" },
        "output-dir": { type: "string" },
        preset: { type: "string" },
        viewport: { type: "string" },
        transport: { type: "string" },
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
      message: `Unknown command "${rawCommand ?? ""}". Expected one of: init, preflight, metadata, deploy, status, skill, browser, screenshots.`,
      nextStep:
        "Invoke one of: init, preflight, metadata, deploy, status, skill, browser, screenshots (or pass --help).",
    };
  }

  const supportsSubcommand =
    commandResult.data === "skill" ||
    commandResult.data === "browser" ||
    commandResult.data === "metadata";
  const maxPositionals = supportsSubcommand ? 2 : 1;
  if (parsed.positionals.length > maxPositionals) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "UNEXPECTED_POSITIONAL_ARGUMENTS",
      message: `Unexpected extra arguments: ${parsed.positionals.slice(maxPositionals).join(" ")}.`,
      nextStep: "Pass options as flags (e.g. --stores chrome,firefox --dry-run --json).",
    };
  }
  const subcommand = supportsSubcommand ? parsed.positionals[1] : undefined;

  const rawStores = typeof parsed.values.stores === "string" ? parsed.values.stores : undefined;
  const store = parseStoreScope(rawStores);
  if (store === null) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_STORE_SCOPE",
      message: `Invalid --stores value "${rawStores ?? ""}". Expected chrome, edge, firefox, play, apple, github, comma-separated combinations, or all.`,
      nextStep:
        "Set --stores to chrome, edge, firefox, play, apple, github, a comma-separated list, or all.",
    };
  }

  const rawChannel = typeof parsed.values.channel === "string" ? parsed.values.channel : undefined;
  let channel: FirefoxChannel | undefined;
  if (rawChannel !== undefined) {
    const channelResult = FirefoxChannelSchema.safeParse(rawChannel.trim().toLowerCase());
    if (!channelResult.success) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_ARGUMENTS",
        message: `Invalid --channel value "${rawChannel}". Expected "listed" or "unlisted".`,
        nextStep: "Set --channel to either listed or unlisted.",
      };
    }
    channel = channelResult.data;
  }

  const rawDistribution =
    typeof parsed.values.distribution === "string" ? parsed.values.distribution : undefined;
  let distribution: AppleDistribution | undefined;
  if (rawDistribution !== undefined) {
    const distResult = AppleDistributionSchema.safeParse(rawDistribution.trim().toLowerCase());
    if (!distResult.success) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_ARGUMENTS",
        message: `Invalid --distribution value "${rawDistribution}". Expected "testflight" or "appstore".`,
        nextStep: "Set --distribution to either testflight or appstore.",
      };
    }
    distribution = distResult.data;
  }

  const rawTrack = typeof parsed.values.track === "string" ? parsed.values.track.trim() : undefined;
  if (rawTrack !== undefined && rawTrack.length === 0) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_ARGUMENTS",
      message: "--track cannot be empty.",
      nextStep: "Set --track to internal, alpha, beta, production, or a custom track name.",
    };
  }

  const rawVersionName =
    typeof parsed.values["version-name"] === "string"
      ? parsed.values["version-name"].trim()
      : undefined;
  const rawBuildNumber =
    typeof parsed.values["build-number"] === "string"
      ? parsed.values["build-number"].trim()
      : undefined;
  const rawTag = typeof parsed.values.tag === "string" ? parsed.values.tag.trim() : undefined;

  const rawDeployPercentage =
    typeof parsed.values["deploy-percentage"] === "string"
      ? parsed.values["deploy-percentage"]
      : undefined;
  let deployPercentage: number | undefined;
  if (rawDeployPercentage !== undefined) {
    const parsedPercentage = Number(rawDeployPercentage.trim());
    if (!Number.isFinite(parsedPercentage) || parsedPercentage <= 0 || parsedPercentage > 100) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_DEPLOY_PERCENTAGE",
        message: `Invalid --deploy-percentage value "${rawDeployPercentage}". Expected a number between 1 and 100.`,
        nextStep: "Set --deploy-percentage to a number between 1 and 100.",
      };
    }
    deployPercentage = parsedPercentage;
  }

  const parseOptionalPort = (raw: string | undefined): number | undefined | null => {
    if (raw === undefined) {
      return undefined;
    }
    const num = Number(raw.trim());
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      return null;
    }
    return num;
  };

  const cdpPort = parseOptionalPort(
    typeof parsed.values["cdp-port"] === "string" ? parsed.values["cdp-port"] : undefined,
  );
  if (cdpPort === null) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_ARGUMENTS",
      message: `Invalid --cdp-port value "${String(parsed.values["cdp-port"])}". Expected an integer between 1 and 65535.`,
      nextStep: "Set --cdp-port to a valid TCP port (e.g. 9222).",
    };
  }

  const vncPort = parseOptionalPort(
    typeof parsed.values["vnc-port"] === "string" ? parsed.values["vnc-port"] : undefined,
  );
  if (vncPort === null) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_ARGUMENTS",
      message: `Invalid --vnc-port value "${String(parsed.values["vnc-port"])}". Expected an integer between 1 and 65535.`,
      nextStep: "Set --vnc-port to a valid TCP port (e.g. 5900).",
    };
  }

  const novncPort = parseOptionalPort(
    typeof parsed.values["novnc-port"] === "string" ? parsed.values["novnc-port"] : undefined,
  );
  if (novncPort === null) {
    return {
      kind: "error",
      json,
      command: commandResult.data,
      errorCode: "INVALID_ARGUMENTS",
      message: `Invalid --novnc-port value "${String(parsed.values["novnc-port"])}". Expected an integer between 1 and 65535.`,
      nextStep: "Set --novnc-port to a valid TCP port (e.g. 6080).",
    };
  }

  const rawPreset = typeof parsed.values.preset === "string" ? parsed.values.preset : undefined;
  let preset: ScreenshotPreset | undefined;
  if (rawPreset !== undefined) {
    const presetResult = ScreenshotPresetSchema.safeParse(rawPreset.trim().toLowerCase());
    if (!presetResult.success) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_ARGUMENTS",
        message: `Invalid --preset value "${rawPreset}". Expected one of: ${ScreenshotPresetSchema.options.join(", ")}.`,
        nextStep: "Set --preset to a supported store viewport preset (e.g. chrome-store).",
      };
    }
    preset = presetResult.data;
  }

  const rawViewport =
    typeof parsed.values.viewport === "string" ? parsed.values.viewport : undefined;
  let viewport: ScreenshotViewport | undefined;
  if (rawViewport !== undefined) {
    const parsedViewport = parseViewportString(rawViewport);
    if (parsedViewport === null) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_ARGUMENTS",
        message: `Invalid --viewport value "${rawViewport}". Expected <width>x<height> (e.g. 1280x800).`,
        nextStep: "Set --viewport to WxH positive integers (e.g. --viewport 1280x800).",
      };
    }
    viewport = parsedViewport;
  }

  const rawTransport =
    typeof parsed.values.transport === "string" ? parsed.values.transport : undefined;
  let transport: ScreenshotTransportMode | undefined;
  if (rawTransport !== undefined) {
    const transportResult = ScreenshotTransportSchema.safeParse(rawTransport.trim().toLowerCase());
    if (!transportResult.success) {
      return {
        kind: "error",
        json,
        command: commandResult.data,
        errorCode: "INVALID_ARGUMENTS",
        message: `Invalid --transport value "${rawTransport}". Expected one of: ${ScreenshotTransportSchema.options.join(", ")}.`,
        nextStep: "Set --transport to auto, cdp, playwright, or agent-browser.",
      };
    }
    transport = transportResult.data;
  }

  return {
    kind: "command",
    options: {
      command: commandResult.data,
      json,
      dryRun: Boolean(parsed.values["dry-run"]),
      publish: Boolean(parsed.values.publish),
      syncMetadata: Boolean(parsed.values["sync-metadata"]),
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
      channel,
      deployPercentage,
      track: rawTrack,
      distribution,
      versionName: rawVersionName && rawVersionName.length > 0 ? rawVersionName : undefined,
      buildNumber: rawBuildNumber && rawBuildNumber.length > 0 ? rawBuildNumber : undefined,
      tag: rawTag && rawTag.length > 0 ? rawTag : undefined,
      subcommand,
      url: typeof parsed.values.url === "string" ? parsed.values.url.trim() : undefined,
      cdpPort,
      vncPort,
      novncPort,
      targetDir: typeof parsed.values.target === "string" ? parsed.values.target.trim() : undefined,
      outputDir:
        typeof parsed.values["output-dir"] === "string"
          ? parsed.values["output-dir"].trim()
          : undefined,
      preset,
      viewport,
      transport,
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
          commands: [
            "init",
            "preflight",
            "metadata",
            "deploy",
            "status",
            "skill",
            "browser",
            "screenshots",
          ],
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

  if (options.command === "metadata") {
    const envelope = await runMetadata({
      cwd,
      ...(options.subcommand !== undefined ? { subcommand: options.subcommand } : {}),
      store: options.store,
      dryRun: options.dryRun,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.versionName !== undefined ? { versionName: options.versionName } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  if (options.command === "deploy") {
    const envelope = await runDeploy({
      cwd,
      store: options.store,
      dryRun: options.dryRun,
      publish: options.publish,
      ...(options.syncMetadata ? { syncMetadata: true } : {}),
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.releaseNotes !== undefined ? { releaseNotes: options.releaseNotes } : {}),
      ...(options.approvalNotes !== undefined ? { approvalNotes: options.approvalNotes } : {}),
      ...(options.channel !== undefined ? { channel: options.channel } : {}),
      ...(options.track !== undefined ? { track: options.track } : {}),
      ...(options.distribution !== undefined ? { distribution: options.distribution } : {}),
      ...(options.versionName !== undefined ? { versionName: options.versionName } : {}),
      ...(options.buildNumber !== undefined ? { buildNumber: options.buildNumber } : {}),
      ...(options.tag !== undefined ? { tag: options.tag } : {}),
      ...(options.deployPercentage !== undefined
        ? { deployPercentage: options.deployPercentage }
        : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  if (options.command === "skill") {
    const envelope = runSkill({
      ...(options.subcommand !== undefined ? { action: options.subcommand } : {}),
      ...(options.targetDir !== undefined ? { targetDir: options.targetDir } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  if (options.command === "browser") {
    const envelope = await runBrowser({
      ...(options.subcommand !== undefined ? { action: options.subcommand } : {}),
      ...(options.url !== undefined ? { url: options.url } : {}),
      ...(options.cdpPort !== undefined ? { cdpPort: options.cdpPort } : {}),
      ...(options.vncPort !== undefined ? { vncPort: options.vncPort } : {}),
      ...(options.novncPort !== undefined ? { novncPort: options.novncPort } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  if (options.command === "screenshots") {
    const envelope = await runScreenshots({
      cwd,
      store: options.store,
      dryRun: options.dryRun,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.url !== undefined ? { url: options.url } : {}),
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
      ...(options.preset !== undefined ? { preset: options.preset } : {}),
      ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
      ...(options.cdpPort !== undefined ? { cdpPort: options.cdpPort } : {}),
      ...(options.transport !== undefined ? { transport: options.transport } : {}),
    });
    emitEnvelope(envelope, options.json, io);
    return envelope.ok ? 0 : 1;
  }

  const envelope = await runStatus({
    cwd,
    store: options.store,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.tag !== undefined ? { tag: options.tag } : {}),
    ...(options.versionName !== undefined ? { versionName: options.versionName } : {}),
  });
  emitEnvelope(envelope, options.json, io);
  return envelope.ok ? 0 : 1;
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
