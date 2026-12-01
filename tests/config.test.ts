import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentFastlaneConfigSchema,
  DEFAULT_CONFIG_FILENAME,
  loadConfig,
  loadValidatedEnv,
  parseDotenvContent,
  resolveChromeCredentials,
  resolveFirefoxCredentials,
  summarizeEnvPresence,
} from "../src/config/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("AgentFastlaneConfigSchema", () => {
  it("parses a valid dual-store configuration and applies defaults", () => {
    const parsed = AgentFastlaneConfigSchema.parse({
      schemaVersion: 1,
      name: "zircon-extension",
      framework: "wxt",
      packageManager: "pnpm",
      privacyPolicyUrl: "https://example.com/privacy",
      stores: {
        chrome: {
          artifactPath: ".output/*-chrome.zip",
          manifestPath: ".output/chrome-mv3/manifest.json",
        },
        firefox: {
          artifactPath: ".output/*-firefox.zip",
          manifestPath: ".output/firefox-mv3/manifest.json",
          addonId: "zircon@example.com",
        },
      },
    });

    expect(parsed.qualityGates).toEqual({});
    expect(parsed.stores.chrome?.enabled).toBe(true);
    expect(parsed.stores.chrome?.publishTarget).toBe("default");
    expect(parsed.stores.firefox?.channel).toBe("listed");
    expect(parsed.stores.firefox?.requiresSourceArchive).toBe(true);
  });

  it("rejects unknown or secret keys placed inside agent-fastlane.config.json", () => {
    const result = AgentFastlaneConfigSchema.safeParse({
      schemaVersion: 1,
      name: "leaky-ext",
      framework: "mv3",
      packageManager: "pnpm",
      clientSecret: "should-never-be-in-config",
      stores: {
        chrome: {
          artifactPath: "dist",
          manifestPath: "dist/manifest.json",
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects configurations with zero stores or non-http privacy URLs", () => {
    expect(
      AgentFastlaneConfigSchema.safeParse({
        schemaVersion: 1,
        name: "empty-stores",
        framework: "vite",
        packageManager: "npm",
        stores: {},
      }).success,
    ).toBe(false);

    expect(
      AgentFastlaneConfigSchema.safeParse({
        schemaVersion: 1,
        name: "bad-url",
        framework: "vite",
        packageManager: "npm",
        privacyPolicyUrl: "file:///etc/passwd",
        stores: {
          chrome: {
            artifactPath: "dist",
            manifestPath: "dist/manifest.json",
          },
        },
      }).success,
    ).toBe(false);
  });
});

describe("loadConfig", () => {
  it("returns CONFIG_NOT_FOUND when configuration file does not exist", () => {
    const dir = makeTempDir();
    const result = loadConfig({ cwd: dir });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe("CONFIG_NOT_FOUND");
      expect(result.configPath).toBe(join(dir, DEFAULT_CONFIG_FILENAME));
    }
  });

  it("returns CONFIG_PARSE_ERROR for malformed JSON", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, DEFAULT_CONFIG_FILENAME), "{ broken json", "utf8");

    const result = loadConfig({ cwd: dir });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe("CONFIG_PARSE_ERROR");
    }
  });

  it("returns CONFIG_VALIDATION_ERROR with field issues for invalid schema", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 2,
        name: "",
        framework: "webpack",
        packageManager: "pnpm",
        stores: {},
      }),
      "utf8",
    );

    const result = loadConfig({ cwd: dir });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe("CONFIG_VALIDATION_ERROR");
      expect(result.issues.length).toBeGreaterThan(0);
    }
  });

  it("loads and returns a validated configuration from disk", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        name: "my-extension",
        framework: "mv3",
        packageManager: "pnpm",
        stores: {
          firefox: {
            artifactPath: ".",
            manifestPath: "manifest.json",
            requiresSourceArchive: false,
          },
        },
      }),
      "utf8",
    );

    const result = loadConfig({ cwd: dir });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.name).toBe("my-extension");
      expect(result.config.stores.firefox?.requiresSourceArchive).toBe(false);
    }
  });
});

describe("validated environment & credential resolvers", () => {
  it("parses .env syntax including quotes, exports, and inline comments", () => {
    const parsed = parseDotenvContent(
      [
        "# comment",
        "CWS_PUBLISHER_ID=pub-123 # trailing note",
        'export CWS_EXTENSION_ID="ext-456"',
        "AMO_API_KEY='user:123:456'",
        "EMPTY_VAR=",
      ].join("\n"),
    );

    expect(parsed).toEqual({
      CWS_PUBLISHER_ID: "pub-123",
      CWS_EXTENSION_ID: "ext-456",
      AMO_API_KEY: "user:123:456",
      EMPTY_VAR: "",
    });
  });

  it("normalizes empty strings to undefined and prefers runtime env over .env file", () => {
    const dir = makeTempDir();
    const dotenvPath = join(dir, ".env");
    writeFileSync(
      dotenvPath,
      [
        "CWS_PUBLISHER_ID=from-file",
        "CWS_EXTENSION_ID=ext-from-file",
        "CWS_CLIENT_ID=   ",
        "AMO_API_KEY=amo-key-file",
        "AMO_API_SECRET=amo-secret-file",
      ].join("\n"),
      "utf8",
    );

    const env = loadValidatedEnv({
      dotenvPath,
      env: {
        CWS_PUBLISHER_ID: "from-runtime",
        AMO_API_KEY: "",
      },
    });

    expect(env.CWS_PUBLISHER_ID).toBe("from-runtime");
    expect(env.CWS_EXTENSION_ID).toBe("ext-from-file");
    expect(env.CWS_CLIENT_ID).toBeUndefined();
    expect(env.AMO_API_KEY).toBe("amo-key-file");
    expect(env.AMO_API_SECRET).toBe("amo-secret-file");
  });

  it("fails fast with MISSING_FIRST_LISTING and actionRequired=agent when Chrome extensionId is absent", () => {
    const env = loadValidatedEnv({
      env: {
        CWS_PUBLISHER_ID: "pub-1",
        CWS_CLIENT_ID: "cid",
        CWS_CLIENT_SECRET: "csec",
        CWS_REFRESH_TOKEN: "rtok",
      },
    });

    const resolved = resolveChromeCredentials(env);
    expect(resolved).toMatchObject({
      ok: false,
      errorCode: "MISSING_FIRST_LISTING",
      actionRequired: "agent",
      missingKeys: ["CWS_EXTENSION_ID"],
    });
    if (!resolved.ok) {
      expect(resolved.nextStep).toContain("agent-browser");
      expect(resolved.nextStep).toContain("details.browserFallback");
    }
  });

  it("resolves Chrome OAuth2 and Service Account credentials cleanly", () => {
    const oauthEnv = loadValidatedEnv({
      env: {
        CWS_PUBLISHER_ID: "pub-1",
        CWS_EXTENSION_ID: "ext-1",
        CWS_CLIENT_ID: "cid-1",
        CWS_CLIENT_SECRET: "secret-value-xyz",
        CWS_REFRESH_TOKEN: "refresh-token-xyz",
      },
    });
    const oauth = resolveChromeCredentials(oauthEnv);
    expect(oauth.ok).toBe(true);
    if (oauth.ok) {
      expect(oauth.authMode).toBe("oauth2");
    }

    const saEnv = loadValidatedEnv({
      env: {
        CWS_PUBLISHER_ID: "pub-2",
        CWS_SERVICE_ACCOUNT_JSON: '{"type":"service_account"}',
      },
    });
    const sa = resolveChromeCredentials(saEnv, {
      enabled: true,
      artifactPath: "dist",
      manifestPath: "dist/manifest.json",
      extensionId: "ext-from-config",
      publishTarget: "default",
    });
    expect(sa.ok).toBe(true);
    if (sa.ok) {
      expect(sa.authMode).toBe("service_account");
      expect(sa.extensionId).toBe("ext-from-config");
    }
  });

  it("resolves Firefox credentials and never leaks secrets in summarizeEnvPresence", () => {
    const env = loadValidatedEnv({
      env: {
        CWS_PUBLISHER_ID: "pub-secret-check",
        CWS_EXTENSION_ID: "ext-secret-check",
        CWS_CLIENT_ID: "cid-super",
        CWS_CLIENT_SECRET: "ultra-secret-cws-value",
        CWS_REFRESH_TOKEN: "ultra-secret-refresh-token",
        AMO_API_KEY: "user:999:111",
        AMO_API_SECRET: "ultra-secret-amo-jwt-secret",
      },
    });

    const firefox = resolveFirefoxCredentials(env, {
      enabled: true,
      artifactPath: ".output/*-firefox.zip",
      manifestPath: ".output/firefox-mv3/manifest.json",
      addonId: "addon@example.com",
      channel: "listed",
      requiresSourceArchive: true,
    });
    expect(firefox).toEqual({
      ok: true,
      apiKey: "user:999:111",
      apiSecret: "ultra-secret-amo-jwt-secret",
      addonId: "addon@example.com",
    });

    const summary = summarizeEnvPresence(env);
    expect(summary).toEqual({
      chrome: {
        authMode: "oauth2",
        hasPublisherId: true,
        hasExtensionId: true,
      },
      firefox: {
        configured: true,
        hasAddonId: false,
      },
    });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("ultra-secret-cws-value");
    expect(serialized).not.toContain("ultra-secret-refresh-token");
    expect(serialized).not.toContain("ultra-secret-amo-jwt-secret");
    expect(serialized).not.toContain("user:999:111");
  });

  it("reports MISSING_CREDENTIALS for missing AMO keys", () => {
    const env = loadValidatedEnv({ env: {} });
    const result = resolveFirefoxCredentials(env);
    expect(result).toMatchObject({
      ok: false,
      errorCode: "MISSING_CREDENTIALS",
      actionRequired: "human",
      missingKeys: ["AMO_API_KEY", "AMO_API_SECRET"],
    });
  });
});
