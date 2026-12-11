import { describe, expect, it } from "vitest";
import { type BrowserRuntimeDeps, runBrowser } from "../src/browser/run.js";

function createFakeDeps(overrides: Partial<BrowserRuntimeDeps> = {}): {
  deps: Partial<BrowserRuntimeDeps>;
  files: Map<string, string>;
  spawned: Array<{ command: string; args: readonly string[]; pid: number }>;
  killed: number[];
  removed: string[];
} {
  const files = new Map<string, string>();
  const spawned: Array<{ command: string; args: readonly string[]; pid: number }> = [];
  const killed: number[] = [];
  const removed: string[] = [];
  let nextPid = 1000;
  const alivePids = new Set<number>();

  const deps: Partial<BrowserRuntimeDeps> = {
    env: {},
    homeDir: "/home/tester",
    tmpDir: "/tmp",
    uid: 1000,
    getVncHosts: () => ["203.0.113.10", "198.51.100.20"],
    commandExists: () => true,
    spawnDetached: (command, args) => {
      const pid = nextPid++;
      alivePids.add(pid);
      spawned.push({ command, args, pid });
      return pid;
    },
    runSync: () => ({ status: 0 }),
    isProcessAlive: (pid) => alivePids.has(pid),
    killPid: (pid) => {
      killed.push(pid);
      alivePids.delete(pid);
    },
    sleep: async () => {},
    generatePin: () => "AbC123XyZ987",
    existsSync: (path) => files.has(path),
    readFileSync: (path) => {
      const val = files.get(path);
      if (val === undefined) {
        throw new Error(`Missing file: ${path}`);
      }
      return val;
    },
    writeFileSync: (path, content) => {
      files.set(path, content);
    },
    mkdirSync: () => {},
    chmodSync: () => {},
    rmSync: (path) => {
      removed.push(path);
      files.delete(path);
    },
    ...overrides,
  };

  return { deps, files, spawned, killed, removed };
}

describe("runBrowser", () => {
  it("starts headless Xvfb, openbox, x11vnc with one-time PIN, and real google-chrome, then stops cleanly", async () => {
    const fake = createFakeDeps();

    const started = await runBrowser({
      action: "start",
      url: "https://play.google.com/console",
      deps: fake.deps,
    });

    expect(started.ok).toBe(true);
    expect(started.command).toBe("browser");
    expect(started.stage).toBe("browser");
    expect(started.status).toBe("RUNNING");
    expect(started.actionRequired).toBe("human");
    expect(started.details.cdpPort).toBe(9222);
    expect(started.details.vncPort).toBe(5900);
    expect(started.details.vncHosts).toEqual(["203.0.113.10", "198.51.100.20"]);
    expect(started.details.vncPin).toBe("AbC123XyZ987");
    expect(started.nextStep).toContain("AbC123XyZ987");
    expect(fake.spawned.map((entry) => entry.command)).toEqual([
      "Xvfb",
      "openbox",
      "x11vnc",
      "google-chrome",
    ]);

    const statusRunning = await runBrowser({ action: "status", deps: fake.deps });
    expect(statusRunning.ok).toBe(true);
    expect(statusRunning.status).toBe("RUNNING");
    expect(statusRunning.details.active).toBe(true);

    const stopped = await runBrowser({ action: "stop", deps: fake.deps });
    expect(stopped.ok).toBe(true);
    expect(stopped.status).toBe("STOPPED");
    expect(fake.killed.length).toBe(4);
    expect(fake.removed.length).toBeGreaterThanOrEqual(2);
  });

  it("skips Xvfb/x11vnc when DISPLAY is already set", async () => {
    const fake = createFakeDeps({ env: { DISPLAY: ":0" } });

    const started = await runBrowser({
      action: "start",
      url: "https://chrome.google.com/webstore/devconsole",
      deps: fake.deps,
    });

    expect(started.ok).toBe(true);
    expect(started.details.display).toBe(":0");
    expect(started.details.vncPort).toBeNull();
    expect(started.details.vncPin).toBeUndefined();
    expect(fake.spawned.map((entry) => entry.command)).toEqual(["google-chrome"]);
  });

  it("fails fast when real Chrome binary is missing", async () => {
    const fake = createFakeDeps({
      commandExists: (cmd) => cmd === "Xvfb" || cmd === "x11vnc",
    });

    const result = await runBrowser({ action: "start", deps: fake.deps });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("CHROME_NOT_FOUND");
  });

  it("fails fast when headless and Xvfb or x11vnc is missing", async () => {
    const fake = createFakeDeps({
      commandExists: (cmd) => cmd === "google-chrome",
    });

    const result = await runBrowser({ action: "start", deps: fake.deps });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("VNC_TOOLS_MISSING");
  });
});
