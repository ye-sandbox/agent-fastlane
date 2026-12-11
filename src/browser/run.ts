import { type SpawnOptions, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type CliEnvelope, createEnvelope } from "../envelope.js";

const DEFAULT_CDP_PORT = 9222;
const DEFAULT_VNC_PORT = 5900;
const DEFAULT_NOVNC_PORT = 6080;
const DEFAULT_DISPLAY = ":99";
const DEFAULT_URL = "https://play.google.com/console";
const NOVNC_WEB_DIRS = ["/usr/share/novnc", "/usr/local/share/novnc"] as const;

const BrowserPidsSchema = z.object({
  chrome: z.number().int().positive().optional(),
  x11vnc: z.number().int().positive().optional(),
  websockify: z.number().int().positive().optional(),
  openbox: z.number().int().positive().optional(),
  xvfb: z.number().int().positive().optional(),
});

const BrowserStateSchema = z.object({
  display: z.string().min(1),
  cdpPort: z.number().int().positive(),
  vncPort: z.number().int().positive().nullable(),
  novncPort: z.number().int().positive().nullable().default(null),
  vncHosts: z.array(z.string()),
  novncUrls: z.array(z.string()).default([]),
  vncPassFile: z.string().min(1).nullable(),
  chromeProfileDir: z.string().min(1),
  url: z.string().min(1),
  pids: BrowserPidsSchema,
  startedAt: z.string().min(1),
});

export type BrowserSessionState = z.infer<typeof BrowserStateSchema>;

export interface BrowserRuntimeDeps {
  readonly env: Record<string, string | undefined>;
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly uid: number;
  readonly getVncHosts: () => string[];
  readonly commandExists: (command: string) => boolean;
  readonly spawnDetached: (
    command: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
  ) => number;
  readonly runSync: (command: string, args: readonly string[]) => { status: number | null };
  readonly isProcessAlive: (pid: number) => boolean;
  readonly killPid: (pid: number) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly generatePin: () => string;
  readonly existsSync: (path: string) => boolean;
  readonly readFileSync: (path: string) => string;
  readonly writeFileSync: (path: string, content: string) => void;
  readonly mkdirSync: (path: string) => void;
  readonly chmodSync: (path: string, mode: number) => void;
  readonly rmSync: (path: string) => void;
}

export interface BrowserRunOptions {
  readonly action?: string;
  readonly url?: string;
  readonly cdpPort?: number;
  readonly vncPort?: number;
  readonly novncPort?: number;
  readonly deps?: Partial<BrowserRuntimeDeps>;
}

function defaultGetVncHosts(): string[] {
  const interfaces = networkInterfaces();
  const hosts: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal) {
        hosts.push(entry.address);
      }
    }
  }
  return [...new Set(hosts)];
}

function defaultCommandExists(command: string): boolean {
  const result = spawnSync("which", [command], { stdio: "ignore" });
  return result.status === 0;
}

function defaultSpawnDetached(
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): number {
  const spawnOptions: SpawnOptions = {
    detached: true,
    stdio: "ignore",
    env: env as NodeJS.ProcessEnv,
  };
  const child = spawn(command, [...args], spawnOptions);
  child.unref();
  if (typeof child.pid !== "number") {
    throw new Error(`Failed to spawn ${command}`);
  }
  return child.pid;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultKillPid(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already exited.
  }
}

function defaultGeneratePin(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(12);
  let pin = "";
  for (const byte of bytes) {
    pin += alphabet[byte % alphabet.length];
  }
  return pin;
}

function createDefaultDeps(): BrowserRuntimeDeps {
  return {
    env: process.env,
    homeDir: homedir(),
    tmpDir: tmpdir(),
    uid: userInfo().uid,
    getVncHosts: defaultGetVncHosts,
    commandExists: defaultCommandExists,
    spawnDetached: defaultSpawnDetached,
    runSync: (command, args) => {
      const res = spawnSync(command, [...args], { stdio: "ignore" });
      return { status: res.status };
    },
    isProcessAlive: defaultIsProcessAlive,
    killPid: defaultKillPid,
    sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    generatePin: defaultGeneratePin,
    existsSync,
    readFileSync: (path) => readFileSync(path, "utf8"),
    writeFileSync: (path, content) => writeFileSync(path, content, "utf8"),
    mkdirSync: (path) => {
      mkdirSync(path, { recursive: true });
    },
    chmodSync,
    rmSync: (path) => rmSync(path, { force: true }),
  };
}

function getStateFilePath(deps: BrowserRuntimeDeps): string {
  const runtimeDir = deps.env.XDG_RUNTIME_DIR?.trim();
  const baseDir = runtimeDir && runtimeDir.length > 0 ? runtimeDir : deps.tmpDir;
  return join(baseDir, `agent-fastlane-browser-${deps.uid}.json`);
}

function readBrowserState(statePath: string, deps: BrowserRuntimeDeps): BrowserSessionState | null {
  if (!deps.existsSync(statePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(deps.readFileSync(statePath));
    const parsed = BrowserStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function createBrowserError(errorCode: string, message: string, nextStep: string): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "browser",
    store: "all",
    stage: "browser",
    status: "FAILED",
    actionRequired: "agent",
    errorCode,
    nextStep,
    details: { message },
  });
}

function resolveChromeBinary(deps: BrowserRuntimeDeps): string | null {
  for (const candidate of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    if (deps.commandExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveNovncWebDir(deps: BrowserRuntimeDeps): string | null {
  for (const dir of NOVNC_WEB_DIRS) {
    if (deps.existsSync(join(dir, "vnc.html"))) {
      return dir;
    }
  }
  return null;
}

function stopStateProcesses(state: BrowserSessionState, deps: BrowserRuntimeDeps): number[] {
  const stoppedPids: number[] = [];
  const pidList = [
    state.pids.chrome,
    state.pids.websockify,
    state.pids.x11vnc,
    state.pids.openbox,
    state.pids.xvfb,
  ];
  for (const pid of pidList) {
    if (pid !== undefined && deps.isProcessAlive(pid)) {
      deps.killPid(pid);
      stoppedPids.push(pid);
    }
  }
  if (state.vncPassFile !== null) {
    deps.rmSync(state.vncPassFile);
  }
  return stoppedPids;
}

export async function runBrowser(options: BrowserRunOptions = {}): Promise<CliEnvelope> {
  const deps: BrowserRuntimeDeps = {
    ...createDefaultDeps(),
    ...(options.deps ?? {}),
  };

  const rawAction = (options.action ?? "status").trim().toLowerCase();
  if (rawAction !== "start" && rawAction !== "stop" && rawAction !== "status") {
    return createBrowserError(
      "INVALID_BROWSER_ACTION",
      `Unsupported browser subcommand "${options.action ?? ""}". Expected start, stop, or status.`,
      "Run `afl browser start [--url <url>]`, `afl browser status`, or `afl browser stop`.",
    );
  }

  const statePath = getStateFilePath(deps);
  const existingState = readBrowserState(statePath, deps);

  if (rawAction === "status") {
    if (existingState === null) {
      return createEnvelope({
        ok: true,
        command: "browser",
        store: "all",
        stage: "browser",
        status: "STOPPED",
        actionRequired: "none",
        errorCode: null,
        nextStep:
          "Run `afl browser start --url <url> --json` to launch a real Chrome + VNC session.",
        details: {
          active: false,
          statePath,
        },
      });
    }

    const chromeAlive =
      existingState.pids.chrome !== undefined && deps.isProcessAlive(existingState.pids.chrome);
    return createEnvelope({
      ok: true,
      command: "browser",
      store: "all",
      stage: "browser",
      status: chromeAlive ? "RUNNING" : "STALE",
      actionRequired: "none",
      errorCode: null,
      nextStep: chromeAlive
        ? `Attach with \`agent-browser --cdp ${existingState.cdpPort} snapshot -i -c\`, or run \`afl browser stop\` when finished.`
        : "Previous browser session exited; run `afl browser stop` then `afl browser start`.",
      details: {
        active: chromeAlive,
        statePath,
        ...existingState,
      },
    });
  }

  if (rawAction === "stop") {
    const stoppedPids = existingState ? stopStateProcesses(existingState, deps) : [];
    deps.rmSync(statePath);
    return createEnvelope({
      ok: true,
      command: "browser",
      store: "all",
      stage: "browser",
      status: "STOPPED",
      actionRequired: "none",
      errorCode: null,
      nextStep: null,
      details: {
        stoppedPids,
        statePath,
      },
    });
  }

  // rawAction === "start"
  if (
    existingState !== null &&
    existingState.pids.chrome !== undefined &&
    deps.isProcessAlive(existingState.pids.chrome)
  ) {
    return createEnvelope({
      ok: true,
      command: "browser",
      store: "all",
      stage: "browser",
      status: "RUNNING",
      actionRequired: "none",
      errorCode: null,
      nextStep: `Browser already running on CDP port ${existingState.cdpPort}. Attach with \`agent-browser --cdp ${existingState.cdpPort} snapshot -i -c\`.`,
      details: {
        reused: true,
        ...existingState,
      },
    });
  }

  if (existingState !== null) {
    stopStateProcesses(existingState, deps);
    deps.rmSync(statePath);
  }

  const chromeBin = resolveChromeBinary(deps);
  if (chromeBin === null) {
    return createBrowserError(
      "CHROME_NOT_FOUND",
      "Real Google Chrome / Chromium binary was not found on PATH.",
      "Install google-chrome-stable so Google Sign-In does not block automated browsers.",
    );
  }

  const cdpPort = options.cdpPort ?? DEFAULT_CDP_PORT;
  const vncPort = options.vncPort ?? DEFAULT_VNC_PORT;
  const novncPort = options.novncPort ?? DEFAULT_NOVNC_PORT;
  const targetUrl = options.url ?? DEFAULT_URL;
  const chromeProfileDir = join(deps.homeDir, ".agent-browser", "chrome-auth");
  deps.mkdirSync(chromeProfileDir);

  const existingDisplay = deps.env.DISPLAY?.trim();
  const isHeadless = !existingDisplay || existingDisplay.length === 0;
  let display = existingDisplay && existingDisplay.length > 0 ? existingDisplay : DEFAULT_DISPLAY;
  let vncPassFile: string | null = null;
  let vncPin: string | null = null;
  let vncHosts: string[] = [];
  let novncUrls: string[] = [];
  let xvfbPid: number | undefined;
  let openboxPid: number | undefined;
  let x11vncPid: number | undefined;
  let websockifyPid: number | undefined;
  let activeNovncPort: number | null = null;

  if (isHeadless) {
    for (const requiredBin of ["Xvfb", "x11vnc"]) {
      if (!deps.commandExists(requiredBin)) {
        return createBrowserError(
          "VNC_TOOLS_MISSING",
          `Headless environment has no DISPLAY and required tool "${requiredBin}" is missing.`,
          "Install xvfb and x11vnc (and optionally openbox) for remote VNC human login.",
        );
      }
    }

    display = DEFAULT_DISPLAY;
    const childEnv: Record<string, string | undefined> = { ...deps.env, DISPLAY: display };
    xvfbPid = deps.spawnDetached("Xvfb", [display, "-screen", "0", "1440x900x24"], childEnv);
    await deps.sleep(500);

    if (deps.commandExists("openbox")) {
      openboxPid = deps.spawnDetached("openbox", [], childEnv);
    }

    vncPin = deps.generatePin();
    vncPassFile = join(deps.tmpDir, `agent-fastlane-vnc-${deps.uid}-${Date.now()}.pass`);
    deps.writeFileSync(vncPassFile, "");
    deps.chmodSync(vncPassFile, 0o600);

    const passwdResult = deps.runSync("x11vnc", ["-storepasswd", vncPin, vncPassFile]);
    if (passwdResult.status !== 0) {
      deps.rmSync(vncPassFile);
      deps.killPid(xvfbPid);
      if (openboxPid !== undefined) {
        deps.killPid(openboxPid);
      }
      return createBrowserError(
        "VNC_START_FAILED",
        "Failed to initialize x11vnc password file.",
        "Verify x11vnc is working and retry `afl browser start`.",
      );
    }

    x11vncPid = deps.spawnDetached(
      "x11vnc",
      [
        "-display",
        display,
        "-rfbauth",
        vncPassFile,
        "-listen",
        "0.0.0.0",
        "-rfbport",
        String(vncPort),
        "-forever",
        "-shared",
      ],
      childEnv,
    );
    vncHosts = deps.getVncHosts();

    const novncWebDir = resolveNovncWebDir(deps);
    if (novncWebDir !== null && deps.commandExists("websockify")) {
      websockifyPid = deps.spawnDetached(
        "websockify",
        [`--web=${novncWebDir}`, `0.0.0.0:${novncPort}`, `127.0.0.1:${vncPort}`],
        childEnv,
      );
      activeNovncPort = novncPort;
      const hostsForUrl = vncHosts.length > 0 ? vncHosts : ["127.0.0.1"];
      novncUrls = hostsForUrl.map((host) => `http://${host}:${novncPort}/vnc.html`);
    }
  }

  const chromeEnv: Record<string, string | undefined> = { ...deps.env, DISPLAY: display };
  const chromePid = deps.spawnDetached(
    chromeBin,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      targetUrl,
    ],
    chromeEnv,
  );
  await deps.sleep(1000);

  const state: BrowserSessionState = {
    display,
    cdpPort,
    vncPort: isHeadless ? vncPort : null,
    novncPort: activeNovncPort,
    vncHosts,
    novncUrls,
    vncPassFile,
    chromeProfileDir,
    url: targetUrl,
    pids: {
      chrome: chromePid,
      ...(websockifyPid !== undefined ? { websockify: websockifyPid } : {}),
      ...(x11vncPid !== undefined ? { x11vnc: x11vncPid } : {}),
      ...(openboxPid !== undefined ? { openbox: openboxPid } : {}),
      ...(xvfbPid !== undefined ? { xvfb: xvfbPid } : {}),
    },
    startedAt: new Date().toISOString(),
  };

  deps.mkdirSync(join(statePath, ".."));
  deps.writeFileSync(statePath, JSON.stringify(state, null, 2));

  const hostsLabel = vncHosts.length > 0 ? vncHosts.join(" or ") : "this host";
  const vncInstructions =
    isHeadless && vncPin !== null
      ? novncUrls.length > 0
        ? `Open ${novncUrls.join(" or ")} in your browser (use http://, not https://) or connect a VNC client to ${hostsLabel}:${vncPort} with one-time PIN "${vncPin}" to complete login/2FA, then attach \`agent-browser --cdp ${cdpPort}\`.`
        : `Connect via a VNC client (not a web browser) to ${hostsLabel}:${vncPort} with one-time PIN "${vncPin}" to complete login/2FA, then attach \`agent-browser --cdp ${cdpPort}\`.`
      : `Chrome opened on DISPLAY ${display}. Complete login/2FA in the browser window, then attach \`agent-browser --cdp ${cdpPort}\`.`;

  return createEnvelope({
    ok: true,
    command: "browser",
    store: "all",
    stage: "browser",
    status: "RUNNING",
    actionRequired: "human",
    errorCode: null,
    nextStep: vncInstructions,
    details: {
      ...state,
      ...(vncPin !== null ? { vncPin } : {}),
      statePath,
    },
  });
}
