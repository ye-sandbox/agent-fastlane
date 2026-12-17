import { describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "../src/cli.js";
import { CliEnvelopeSchema } from "../src/envelope.js";

function createBufferIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (chunk: string) => stdout.push(chunk),
      stderr: (chunk: string) => stderr.push(chunk),
    },
    getStdout: () => stdout.join(""),
    getStderr: () => stderr.join(""),
  };
}

describe("parseCliArgs", () => {
  it("parses --help and empty argv as help", () => {
    expect(parseCliArgs([])).toEqual({ kind: "help", json: false });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help", json: false });
    expect(parseCliArgs(["-h", "--json"])).toEqual({ kind: "help", json: true });
  });

  it("parses --version and -v", () => {
    expect(parseCliArgs(["--version"])).toEqual({ kind: "version", json: false });
    expect(parseCliArgs(["-v", "--json"])).toEqual({ kind: "version", json: true });
  });

  it("parses valid subcommands and store scopes", () => {
    expect(
      parseCliArgs([
        "deploy",
        "--stores",
        "chrome,firefox",
        "--dry-run",
        "--publish",
        "--json",
        "--config",
        "./custom.json",
        "--channel",
        "unlisted",
        "--deploy-percentage",
        "25",
        "--release-notes",
        "Bug fixes",
        "--approval-notes",
        "Build via pnpm build",
      ]),
    ).toEqual({
      kind: "command",
      options: {
        command: "deploy",
        json: true,
        dryRun: true,
        publish: true,
        syncMetadata: false,
        force: false,
        store: "chrome,firefox",
        configPath: "./custom.json",
        releaseNotes: "Bug fixes",
        approvalNotes: "Build via pnpm build",
        channel: "unlisted",
        deployPercentage: 25,
        track: undefined,
        distribution: undefined,
        versionName: undefined,
        buildNumber: undefined,
        subcommand: undefined,
        url: undefined,
        cdpPort: undefined,
        vncPort: undefined,
        novncPort: undefined,
        targetDir: undefined,
        outputDir: undefined,
        preset: undefined,
        viewport: undefined,
        transport: undefined,
      },
    });

    expect(
      parseCliArgs(["metadata", "sync", "--stores", "play,apple", "--dry-run", "--json"]),
    ).toMatchObject({
      kind: "command",
      options: {
        command: "metadata",
        subcommand: "sync",
        store: "play,apple",
        dryRun: true,
        json: true,
      },
    });

    expect(
      parseCliArgs(["deploy", "--stores", "play,apple", "--sync-metadata", "--dry-run", "--json"]),
    ).toMatchObject({
      kind: "command",
      options: {
        command: "deploy",
        store: "play,apple",
        syncMetadata: true,
        dryRun: true,
        json: true,
      },
    });

    expect(
      parseCliArgs([
        "deploy",
        "--stores",
        "play,apple",
        "--track",
        "production",
        "--distribution",
        "testflight",
        "--version-name",
        "2.0.0",
        "--build-number",
        "42",
        "--deploy-percentage",
        "20",
        "--dry-run",
        "--publish",
        "--json",
      ]),
    ).toMatchObject({
      kind: "command",
      options: {
        command: "deploy",
        store: "play,apple",
        track: "production",
        distribution: "testflight",
        versionName: "2.0.0",
        buildNumber: "42",
        deployPercentage: 20,
      },
    });

    expect(
      parseCliArgs(["deploy", "--stores", "apple,play,chrome,edge,firefox,github"]),
    ).toMatchObject({
      kind: "command",
      options: { command: "deploy", store: "all" },
    });

    expect(parseCliArgs(["deploy", "--stores", "apple,play,chrome,firefox"])).toMatchObject({
      kind: "command",
      options: { command: "deploy", store: "chrome,firefox,play,apple" },
    });

    expect(parseCliArgs(["init", "--force", "--dry-run", "--json"])).toMatchObject({
      kind: "command",
      options: { command: "init", force: true, dryRun: true, json: true },
    });

    expect(parseCliArgs(["status", "--stores", "chrome"])).toMatchObject({
      kind: "command",
      options: { command: "status", store: "chrome" },
    });

    expect(parseCliArgs(["preflight", "--stores", "firefox"])).toMatchObject({
      kind: "command",
      options: { command: "preflight", store: "firefox" },
    });

    expect(parseCliArgs(["skill", "install", "--target", "/tmp/skills", "--json"])).toMatchObject({
      kind: "command",
      options: {
        command: "skill",
        subcommand: "install",
        targetDir: "/tmp/skills",
        json: true,
      },
    });

    expect(
      parseCliArgs([
        "browser",
        "start",
        "--url",
        "https://play.google.com/console",
        "--cdp-port",
        "9222",
        "--vnc-port",
        "5900",
        "--novnc-port",
        "6080",
        "--json",
      ]),
    ).toMatchObject({
      kind: "command",
      options: {
        command: "browser",
        subcommand: "start",
        url: "https://play.google.com/console",
        cdpPort: 9222,
        vncPort: 5900,
        novncPort: 6080,
        json: true,
      },
    });
  });

  it("returns structured errors on unknown commands, flags, or store scopes", () => {
    expect(parseCliArgs(["shipit", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "UNKNOWN_COMMAND",
    });

    expect(parseCliArgs(["deploy", "--bogus-flag", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "INVALID_ARGUMENTS",
    });

    expect(parseCliArgs(["deploy", "--stores", "safari", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "INVALID_STORE_SCOPE",
    });

    expect(parseCliArgs(["deploy", "--channel", "beta", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "INVALID_ARGUMENTS",
    });

    expect(parseCliArgs(["deploy", "--deploy-percentage", "150", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "INVALID_DEPLOY_PERCENTAGE",
    });

    expect(parseCliArgs(["deploy", "--distribution", "enterprise", "--json"])).toMatchObject({
      kind: "error",
      json: true,
      errorCode: "INVALID_ARGUMENTS",
    });
  });
});

describe("runCli", () => {
  it("prints help text and exits 0", async () => {
    const buf = createBufferIo();
    const exitCode = await runCli(["--help"], buf.io, "0.1.0");

    expect(exitCode).toBe(0);
    expect(buf.getStdout()).toContain("agent-fastlane (afl) v0.1.0");
    expect(buf.getStderr()).toBe("");
  });

  it("prints version in plain and --json modes", async () => {
    const plain = createBufferIo();
    expect(await runCli(["--version"], plain.io, "0.1.0")).toBe(0);
    expect(plain.getStdout()).toBe("0.1.0\n");

    const json = createBufferIo();
    expect(await runCli(["--version", "--json"], json.io, "0.1.0")).toBe(0);
    expect(JSON.parse(json.getStdout())).toEqual({ ok: true, version: "0.1.0" });
  });

  it("emits a valid single-line JSON envelope on unknown flag with --json", async () => {
    const buf = createBufferIo();
    const exitCode = await runCli(["deploy", "--unknown-flag", "--json"], buf.io, "0.1.0");

    expect(exitCode).toBe(1);
    expect(buf.getStderr()).toBe("");
    const lines = buf.getStdout().trim().split("\n");
    expect(lines).toHaveLength(1);

    const envelope = CliEnvelopeSchema.parse(JSON.parse(lines[0] ?? ""));
    expect(envelope.ok).toBe(false);
    expect(envelope.errorCode).toBe("INVALID_ARGUMENTS");
    expect(envelope.actionRequired).toBe("agent");
  });

  it("emits structured CONFIG_NOT_FOUND envelope when deploy or status runs without config", async () => {
    const deployBuf = createBufferIo();
    const deployExit = await runCli(
      ["deploy", "--stores", "chrome", "--dry-run", "--json"],
      deployBuf.io,
      "0.1.0",
      "/tmp",
    );

    expect(deployExit).toBe(1);
    const deployEnvelope = CliEnvelopeSchema.parse(JSON.parse(deployBuf.getStdout()));
    expect(deployEnvelope).toMatchObject({
      ok: false,
      command: "deploy",
      store: "chrome",
      stage: "config",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CONFIG_NOT_FOUND",
    });

    const statusBuf = createBufferIo();
    const statusExit = await runCli(
      ["status", "--stores", "firefox", "--json"],
      statusBuf.io,
      "0.1.0",
      "/tmp",
    );

    expect(statusExit).toBe(1);
    const statusEnvelope = CliEnvelopeSchema.parse(JSON.parse(statusBuf.getStdout()));
    expect(statusEnvelope).toMatchObject({
      ok: false,
      command: "status",
      store: "firefox",
      stage: "config",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CONFIG_NOT_FOUND",
    });
  });

  it("parses screenshots flags and executes screenshots --dry-run --json", async () => {
    const parsed = parseCliArgs([
      "screenshots",
      "--url",
      "https://example.com/demo",
      "--output-dir",
      "./shots",
      "--preset",
      "chrome-store",
      "--viewport",
      "1280x800",
      "--transport",
      "cdp",
      "--cdp-port",
      "9222",
      "--dry-run",
      "--json",
    ]);
    expect(parsed.kind).toBe("command");
    if (parsed.kind === "command") {
      expect(parsed.options.command).toBe("screenshots");
      expect(parsed.options.preset).toBe("chrome-store");
      expect(parsed.options.viewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 1 });
      expect(parsed.options.transport).toBe("cdp");
      expect(parsed.options.outputDir).toBe("./shots");
    }

    const invalidViewport = parseCliArgs(["screenshots", "--viewport", "bad"]);
    expect(invalidViewport).toMatchObject({
      kind: "error",
      errorCode: "INVALID_ARGUMENTS",
    });

    const buf = createBufferIo();
    const exitCode = await runCli(
      ["screenshots", "--url", "https://example.com", "--dry-run", "--json"],
      buf.io,
      "0.1.0",
      "/tmp",
    );
    expect(exitCode).toBe(0);
    const envelope = CliEnvelopeSchema.parse(JSON.parse(buf.getStdout()));
    expect(envelope).toMatchObject({
      ok: true,
      command: "screenshots",
      stage: "screenshots",
      status: "DRY_RUN_OK",
    });
  });

  it("enforces hermetic networking by blocking outbound fetch calls", async () => {
    await expect(fetch("https://chromewebstore.googleapis.com/v2/health")).rejects.toThrow();
  });
});
