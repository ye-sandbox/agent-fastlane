import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  AgentFastlaneConfigSchema,
  DEFAULT_CONFIG_FILENAME,
  loadConfig,
} from "../src/config/index.js";
import { CliEnvelopeSchema } from "../src/envelope.js";
import { detectExtensionProject, detectProject, runInit } from "../src/init/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-init-test-"));
  tempDirs.push(dir);
  return dir;
}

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("detectExtensionProject", () => {
  it("detects a WXT project with pnpm scripts and source-code archive requirements", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "wxt.config.ts"), "export default defineConfig({});\n", "utf8");
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    writeFileSync(join(dir, ".gitignore"), "node_modules\n.env\n", "utf8");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "zircon-extension",
        packageManager: "pnpm@12.16.1",
        scripts: {
          typecheck: "tsc --noEmit",
          lint: "biome check .",
          test: "vitest run",
          build: "wxt build",
          zip: "wxt zip",
          "zip:firefox": "wxt zip -b firefox",
        },
        devDependencies: {
          wxt: "^0.20.0",
        },
      }),
      "utf8",
    );

    const detected = detectExtensionProject(dir);
    expect(detected.framework).toBe("wxt");
    expect(detected.packageManager).toBe("pnpm");
    expect(detected.detectedFiles).toContain("wxt.config.ts");
    expect(detected.warnings).toEqual([]);
    expect(detected.config).toEqual({
      schemaVersion: 1,
      name: "zircon-extension",
      framework: "wxt",
      packageManager: "pnpm",
      qualityGates: {
        typecheck: "pnpm run typecheck",
        lint: "pnpm run lint",
        test: "pnpm run test",
        build: "pnpm run build",
      },
      stores: {
        chrome: {
          enabled: true,
          artifactPath: ".output/*-chrome.zip",
          manifestPath: ".output/chrome-mv3/manifest.json",
          buildCommand: "pnpm run zip",
          publishTarget: "default",
        },
        firefox: {
          enabled: true,
          artifactPath: ".output/*-firefox.zip",
          manifestPath: ".output/firefox-mv3/manifest.json",
          buildCommand: "pnpm run zip:firefox",
          channel: "listed",
          requiresSourceArchive: true,
          sourceArchivePath: ".output/source-code.zip",
        },
      },
    });
  });

  it("detects a Vite extension project with npm lockfile", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "vite.config.ts"), "export default {};\n", "utf8");
    writeFileSync(join(dir, "package-lock.json"), "{}\n", "utf8");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "vite-crx-demo",
        scripts: {
          build: "vite build",
          test: "vitest run",
        },
        devDependencies: {
          vite: "^7.0.0",
          "@crxjs/vite-plugin": "^2.0.0",
        },
      }),
      "utf8",
    );

    const detected = detectExtensionProject(dir, "chrome");
    expect(detected.framework).toBe("vite");
    expect(detected.packageManager).toBe("npm");
    expect(detected.config.stores.chrome).toEqual({
      enabled: true,
      artifactPath: "dist",
      manifestPath: "dist/manifest.json",
      buildCommand: "npm run build",
      publishTarget: "default",
    });
    expect(detected.config.stores.firefox).toBeUndefined();
  });

  it("detects a plain MV3 extension and extracts gecko addonId without requiring source archive", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Plain MV3 Helper",
        version: "1.0.0",
        browser_specific_settings: {
          gecko: {
            id: "plain-helper@ye-sandbox.dev",
          },
        },
      }),
      "utf8",
    );

    const detected = detectExtensionProject(dir);
    expect(detected.framework).toBe("mv3");
    expect(detected.config.name).toBe("Plain MV3 Helper");
    expect(detected.config.stores.chrome).toEqual({
      enabled: true,
      artifactPath: "src",
      manifestPath: "src/manifest.json",
      publishTarget: "default",
    });
    expect(detected.config.stores.firefox).toEqual({
      enabled: true,
      artifactPath: "src",
      manifestPath: "src/manifest.json",
      addonId: "plain-helper@ye-sandbox.dev",
      channel: "listed",
      requiresSourceArchive: false,
    });
  });

  it("warns when .gitignore does not exclude .env", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "X" }));
    writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n", "utf8");

    const detected = detectExtensionProject(dir);
    expect(detected.warnings.some((w) => w.includes(".env"))).toBe(true);
  });

  it("detects standard Android, iOS, and dual mobile projects cleanly", () => {
    const androidDir = makeTempDir();
    mkdirSync(join(androidDir, "android", "app"), { recursive: true });
    writeFileSync(join(androidDir, "android", "gradlew"), "#!/bin/sh\n", "utf8");
    writeFileSync(
      join(androidDir, "android", "app", "build.gradle.kts"),
      'android {\n  defaultConfig {\n    applicationId = "com.example.androidapp"\n  }\n}\n',
      "utf8",
    );

    const detectedAndroid = detectProject(androidDir);
    expect(detectedAndroid.framework).toBe("android");
    expect(detectedAndroid.config.stores.chrome).toBeUndefined();
    expect(detectedAndroid.config.stores.firefox).toBeUndefined();
    expect(detectedAndroid.config.stores.play).toEqual({
      enabled: true,
      artifactPath: "android/app/build/outputs/bundle/release/*.aab",
      artifactType: "aab",
      packageName: "com.example.androidapp",
      track: "internal",
      releaseStatus: "completed",
      defaultLocale: "en-US",
      buildCommand: "./android/gradlew bundleRelease",
    });

    const mobileDir = makeTempDir();
    mkdirSync(join(mobileDir, "android", "app"), { recursive: true });
    mkdirSync(join(mobileDir, "ios", "SampleApp.xcodeproj"), { recursive: true });
    mkdirSync(join(mobileDir, "ios", "SampleApp"), { recursive: true });
    writeFileSync(
      join(mobileDir, "android", "app", "build.gradle"),
      'defaultConfig { applicationId "com.example.dualapp" }\n',
      "utf8",
    );
    writeFileSync(
      join(mobileDir, "ios", "SampleApp", "Info.plist"),
      "<plist><dict><key>CFBundleIdentifier</key><string>com.example.dualapp.ios</string></dict></plist>",
      "utf8",
    );

    const detectedMobile = detectProject(mobileDir);
    expect(detectedMobile.framework).toBe("mobile");
    expect(detectedMobile.config.stores.play?.packageName).toBe("com.example.dualapp");
    expect(detectedMobile.config.stores.apple).toEqual({
      enabled: true,
      artifactPath: "ios/build/*.ipa",
      platform: "IOS",
      bundleId: "com.example.dualapp.ios",
      distribution: "appstore",
      defaultLocale: "en-US",
    });
  });
});

describe("runInit & CLI init wiring", () => {
  it("supports --dry-run without writing agent-fastlane.config.json to disk", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "wxt.config.ts"), "export default {};\n", "utf8");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dry-run-ext" }), "utf8");

    const buf = createBufferIo();
    const exitCode = await runCli(["init", "--dry-run", "--json"], buf.io, "0.1.0", dir);

    expect(exitCode).toBe(0);
    expect(buf.getStderr()).toBe("");
    expect(existsSync(join(dir, DEFAULT_CONFIG_FILENAME))).toBe(false);

    const lines = buf.getStdout().trim().split("\n");
    expect(lines).toHaveLength(1);
    const envelope = CliEnvelopeSchema.parse(JSON.parse(lines[0] ?? ""));
    expect(envelope).toMatchObject({
      ok: true,
      command: "init",
      store: "all",
      stage: "config",
      status: "DRY_RUN_OK",
      actionRequired: "none",
      errorCode: null,
      details: {
        dryRun: true,
        written: false,
        framework: "wxt",
      },
    });
  });

  it("writes validated agent-fastlane.config.json and refuses overwrite unless --force is set", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "mv3-cli-test" }),
      "utf8",
    );

    const first = createBufferIo();
    expect(await runCli(["init", "--stores", "firefox", "--json"], first.io, "0.1.0", dir)).toBe(0);

    const firstEnvelope = CliEnvelopeSchema.parse(JSON.parse(first.getStdout()));
    expect(firstEnvelope.ok).toBe(true);
    expect(firstEnvelope.status).toBe("READY");
    expect(firstEnvelope.store).toBe("firefox");

    const loaded = loadConfig({ cwd: dir });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.config.name).toBe("mv3-cli-test");
      expect(loaded.config.stores.chrome).toBeUndefined();
      expect(loaded.config.stores.firefox?.enabled).toBe(true);
    }

    // Second run without --force must fail fast with CONFIG_ALREADY_EXISTS
    const collision = createBufferIo();
    expect(await runCli(["init", "--json"], collision.io, "0.1.0", dir)).toBe(1);
    const collisionEnvelope = CliEnvelopeSchema.parse(JSON.parse(collision.getStdout()));
    expect(collisionEnvelope).toMatchObject({
      ok: false,
      command: "init",
      stage: "config",
      status: "FAILED",
      actionRequired: "agent",
      errorCode: "CONFIG_ALREADY_EXISTS",
    });

    // With --force, overwrites cleanly
    const forced = createBufferIo();
    expect(await runCli(["init", "--force", "--json"], forced.io, "0.1.0", dir)).toBe(0);
    const forcedEnvelope = CliEnvelopeSchema.parse(JSON.parse(forced.getStdout()));
    expect(forcedEnvelope.ok).toBe(true);
    expect(forcedEnvelope.details.overwritten).toBe(true);

    const writtenJson = JSON.parse(readFileSync(join(dir, DEFAULT_CONFIG_FILENAME), "utf8"));
    const parsedConfig = AgentFastlaneConfigSchema.parse(writtenJson);
    expect(parsedConfig.stores.chrome).toBeDefined();
    expect(parsedConfig.stores.firefox).toBeDefined();
  });

  it("supports custom --config path and plain-text output mode", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "vite.config.mjs"), "export default {};\n", "utf8");

    const buf = createBufferIo();
    const exitCode = await runCli(
      ["init", "--config", "config/custom-afl.json"],
      buf.io,
      "0.1.0",
      dir,
    );

    expect(exitCode).toBe(0);
    expect(buf.getStderr()).toBe("");
    expect(buf.getStdout()).toContain("[READY] Detected vite project");
    expect(existsSync(join(dir, "config", "custom-afl.json"))).toBe(true);
  });

  it("surfaces dry-run warning when config already exists without --force", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, DEFAULT_CONFIG_FILENAME), "{}\n", "utf8");

    const envelope = runInit({
      cwd: dir,
      store: "all",
      dryRun: true,
      force: false,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.status).toBe("DRY_RUN_OK");
    expect(envelope.details.alreadyExists).toBe(true);
    expect(Array.isArray(envelope.details.warnings)).toBe(true);
  });
});
