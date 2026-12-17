import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGithubReleasesClient,
  GITHUB_API_BASE_URL,
  GITHUB_UPLOADS_BASE_URL,
  GithubAdapterError,
  getGithubAssetContentType,
  normalizeGithubStatus,
  resolveGithubTagName,
} from "../src/adapters/github-releases.js";
import { runCli } from "../src/cli.js";
import { loadValidatedEnv, resolveGithubCredentials } from "../src/config/env.js";
import { AgentFastlaneConfigSchema } from "../src/config/schema.js";
import { runDeploy } from "../src/deploy/run.js";
import { scrubString } from "../src/envelope.js";
import { runInit } from "../src/init/run.js";
import { runPreflight } from "../src/preflight/run.js";
import { runStatus } from "../src/status/run.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "afl-gh-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMinimalPkZipBuffer(): Buffer {
  // Minimal 22-byte End of Central Directory (EOCD) record for PKZIP signature
  const buf = Buffer.alloc(22);
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x05;
  buf[3] = 0x06;
  return buf;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitHub Releases config & env validation", () => {
  it("validates stores.github defaults and options in AgentFastlaneConfigSchema", () => {
    const parsed = AgentFastlaneConfigSchema.parse({
      schemaVersion: 1,
      name: "demo-app",
      framework: "wxt",
      packageManager: "pnpm",
      stores: {
        github: {
          artifactPath: "dist/app.zip",
          artifactPaths: ["dist/app.xpi"],
          owner: "ye-sandbox",
          repo: "demo-app",
          draft: true,
          prerelease: true,
        },
      },
    });

    expect(parsed.stores.github).toMatchObject({
      enabled: true,
      artifactPath: "dist/app.zip",
      artifactPaths: ["dist/app.xpi"],
      owner: "ye-sandbox",
      repo: "demo-app",
      tagPattern: "v${version}",
      releaseNamePattern: "v${version}",
      draft: true,
      prerelease: true,
      generateReleaseNotes: false,
      overwriteAssets: true,
    });
  });

  it("resolves GITHUB_TOKEN and owner/repo from GITHUB_REPOSITORY or config", () => {
    const env = loadValidatedEnv({
      env: {
        GITHUB_TOKEN: "ghp_12345678901234567890123456",
        GITHUB_REPOSITORY: "ye-sandbox/agent-fastlane",
      },
    });

    const resolved = resolveGithubCredentials(env);
    expect(resolved).toEqual({
      ok: true,
      token: "ghp_12345678901234567890123456",
      owner: "ye-sandbox",
      repo: "agent-fastlane",
    });
  });

  it("returns MISSING_CREDENTIALS when GITHUB_TOKEN or repo is absent", () => {
    const env = loadValidatedEnv({ env: {} });
    const resolved = resolveGithubCredentials(env);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.errorCode).toBe("MISSING_CREDENTIALS");
      expect(resolved.actionRequired).toBe("human");
      expect(resolved.missingKeys).toContain("GITHUB_TOKEN");
    }
  });

  it("scrubs GITHUB_TOKEN and GitHub PAT prefixes from strings", () => {
    const raw =
      "Authorization: Bearer ghp_12345678901234567890123456 GITHUB_TOKEN=github_pat_abcdef1234567890123456";
    const scrubbed = scrubString(raw);
    expect(scrubbed).not.toContain("ghp_12345678901234567890123456");
    expect(scrubbed).not.toContain("github_pat_abcdef1234567890123456");
    expect(scrubbed).toContain("[REDACTED]");
  });

  it("resolves tagPattern and asset content types", () => {
    expect(resolveGithubTagName("v${version}", "1.2.3")).toBe("v1.2.3");
    expect(getGithubAssetContentType("build/ext.zip")).toBe("application/zip");
    expect(getGithubAssetContentType("build/ext.xpi")).toBe("application/x-xpinstall");
    expect(getGithubAssetContentType("build/app.apk")).toBe(
      "application/vnd.android.package-archive",
    );
    expect(getGithubAssetContentType("build/app.ipa")).toBe("application/octet-stream");
  });
});

describe("GitHub Releases adapter (MockAgent)", () => {
  it("creates a release and uploads multiple assets (.zip, .xpi, .apk, .ipa)", async () => {
    const dir = createTempDir();
    const zipPath = join(dir, "ext.zip");
    const xpiPath = join(dir, "ext.xpi");
    const apkPath = join(dir, "app.apk");
    const ipaPath = join(dir, "app.ipa");
    for (const p of [zipPath, xpiPath, apkPath, ipaPath]) {
      writeFileSync(p, createMinimalPkZipBuffer());
    }

    const mockAgent = getMockAgent();
    const apiPool = mockAgent.get(GITHUB_API_BASE_URL);
    const uploadsPool = mockAgent.get(GITHUB_UPLOADS_BASE_URL);

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/tags/v1.0.0",
        method: "GET",
      })
      .reply(404, JSON.stringify({ message: "Not Found" }));

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases",
        method: "POST",
      })
      .reply(
        201,
        JSON.stringify({
          id: 9001,
          tag_name: "v1.0.0",
          name: "v1.0.0",
          body: "Release notes",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/ye-sandbox/demo/releases/tag/v1.0.0",
          assets: [],
        }),
      );

    for (const [idx, name] of ["ext.zip", "ext.xpi", "app.apk", "app.ipa"].entries()) {
      uploadsPool
        .intercept({
          path: `/repos/ye-sandbox/demo/releases/9001/assets?name=${encodeURIComponent(name)}`,
          method: "POST",
        })
        .reply(
          201,
          JSON.stringify({
            id: 500 + idx,
            name,
            size: 22,
            content_type: getGithubAssetContentType(name),
            browser_download_url: `https://github.com/ye-sandbox/demo/releases/download/v1.0.0/${name}`,
          }),
        );
    }

    const client = createGithubReleasesClient({
      credentials: {
        ok: true,
        token: "ghp_12345678901234567890123456",
        owner: "ye-sandbox",
        repo: "demo",
      },
      sleep: async () => {},
    });

    const result = await client.deployRelease({
      tagName: "v1.0.0",
      releaseName: "v1.0.0",
      body: "Release notes",
      draft: false,
      prerelease: false,
      artifactPaths: [zipPath, xpiPath, apkPath, ipaPath],
    });

    expect(result.ok).toBe(true);
    expect(result.created).toBe(true);
    expect(result.releaseId).toBe(9001);
    expect(result.status).toBe("PUBLISHED");
    expect(result.assets.map((a) => a.name)).toEqual(["ext.zip", "ext.xpi", "app.apk", "app.ipa"]);
  });

  it("updates an existing release and overwrites colliding assets", async () => {
    const dir = createTempDir();
    const zipPath = join(dir, "ext.zip");
    writeFileSync(zipPath, createMinimalPkZipBuffer());

    const mockAgent = getMockAgent();
    const apiPool = mockAgent.get(GITHUB_API_BASE_URL);
    const uploadsPool = mockAgent.get(GITHUB_UPLOADS_BASE_URL);

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/tags/v1.1.0",
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          id: 9002,
          tag_name: "v1.1.0",
          name: "v1.1.0",
          draft: true,
          prerelease: false,
          html_url: "https://github.com/ye-sandbox/demo/releases/tag/v1.1.0",
          assets: [{ id: 777, name: "ext.zip" }],
        }),
      );

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/9002",
        method: "PATCH",
      })
      .reply(
        200,
        JSON.stringify({
          id: 9002,
          tag_name: "v1.1.0",
          name: "v1.1.0",
          draft: false,
          prerelease: true,
          html_url: "https://github.com/ye-sandbox/demo/releases/tag/v1.1.0",
          assets: [{ id: 777, name: "ext.zip" }],
        }),
      );

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/assets/777",
        method: "DELETE",
      })
      .reply(204, "");

    uploadsPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/9002/assets?name=ext.zip",
        method: "POST",
      })
      .reply(
        201,
        JSON.stringify({
          id: 778,
          name: "ext.zip",
          size: 22,
          content_type: "application/zip",
          browser_download_url:
            "https://github.com/ye-sandbox/demo/releases/download/v1.1.0/ext.zip",
        }),
      );

    const client = createGithubReleasesClient({
      credentials: {
        ok: true,
        token: "ghp_12345678901234567890123456",
        owner: "ye-sandbox",
        repo: "demo",
      },
      sleep: async () => {},
    });

    const result = await client.deployRelease({
      tagName: "v1.1.0",
      draft: false,
      prerelease: true,
      overwriteAssets: true,
      artifactPaths: [zipPath],
    });

    expect(result.created).toBe(false);
    expect(result.status).toBe("PRERELEASE");
    expect(result.assets[0]?.id).toBe(778);
  });

  it("retries transient 503 on GET and maps 401 to AUTH_FAILED without leaking token", async () => {
    const mockAgent = getMockAgent();
    const apiPool = mockAgent.get(GITHUB_API_BASE_URL);

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/latest",
        method: "GET",
      })
      .reply(503, JSON.stringify({ message: "Service Unavailable" }));

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/latest",
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          id: 9010,
          tag_name: "v2.0.0",
          name: "v2.0.0",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/ye-sandbox/demo/releases/tag/v2.0.0",
          assets: [],
        }),
      );

    const client = createGithubReleasesClient({
      credentials: {
        ok: true,
        token: "ghp_secretTokenValue12345678901234",
        owner: "ye-sandbox",
        repo: "demo",
      },
      sleep: async () => {},
      random: () => 0.5,
    });

    const status = await client.fetchStatus();
    expect(status.status).toBe("PUBLISHED");
    expect(status.tagName).toBe("v2.0.0");

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/demo/releases/tags/v2.0.1",
        method: "GET",
      })
      .reply(
        401,
        JSON.stringify({ message: "Bad credentials ghp_secretTokenValue12345678901234" }),
      );

    await expect(client.fetchStatus({ tagName: "v2.0.1" })).rejects.toMatchObject({
      code: "AUTH_FAILED",
      actionRequired: "human",
    });

    try {
      apiPool
        .intercept({
          path: "/repos/ye-sandbox/demo/releases/tags/v2.0.2",
          method: "GET",
        })
        .reply(
          401,
          JSON.stringify({ message: "Bad credentials ghp_secretTokenValue12345678901234" }),
        );
      await client.fetchStatus({ tagName: "v2.0.2" });
    } catch (err) {
      expect(err).toBeInstanceOf(GithubAdapterError);
      expect((err as GithubAdapterError).message).not.toContain(
        "ghp_secretTokenValue12345678901234",
      );
    }
  });

  it("normalizes GitHub release status states", () => {
    expect(normalizeGithubStatus(null)).toBe("NOT_FOUND");
    expect(
      normalizeGithubStatus({
        id: 1,
        tag_name: "v1.0.0",
        draft: true,
        prerelease: false,
        html_url: "https://example.com",
        assets: [],
      }),
    ).toBe("DRAFT");
    expect(
      normalizeGithubStatus({
        id: 1,
        tag_name: "v1.0.0",
        draft: false,
        prerelease: true,
        html_url: "https://example.com",
        assets: [],
      }),
    ).toBe("PRERELEASE");
  });
});

describe("GitHub Releases CLI command integration (init, preflight, deploy, status)", () => {
  it("runs init, preflight, deploy (--dry-run and --publish), and status for --stores github", async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "sideload-demo",
        version: "1.4.0",
        repository: "https://github.com/ye-sandbox/sideload-demo.git",
        scripts: {
          build: "echo build",
        },
      }),
    );
    writeFileSync(join(dir, "dist", "sideload-demo.zip"), createMinimalPkZipBuffer());

    const initEnv = runInit({ cwd: dir, store: "github", dryRun: false, force: true });
    expect(initEnv.ok).toBe(true);
    expect(initEnv.store).toBe("github");

    const preflightEnv = await runPreflight({
      cwd: dir,
      store: "github",
      dryRun: false,
      commandRunner: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
    });
    expect(preflightEnv.ok).toBe(true);

    const env = {
      GITHUB_TOKEN: "ghp_12345678901234567890123456",
    };

    const dryRunDeploy = await runDeploy({
      cwd: dir,
      store: "github",
      dryRun: true,
      publish: true,
      releaseNotes: "Sideload release 1.4.0",
      env,
      commandRunner: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
    });
    expect(dryRunDeploy).toMatchObject({
      ok: true,
      status: "DRY_RUN_OK",
      errorCode: null,
    });

    const mockAgent = getMockAgent();
    const apiPool = mockAgent.get(GITHUB_API_BASE_URL);
    const uploadsPool = mockAgent.get(GITHUB_UPLOADS_BASE_URL);

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/sideload-demo/releases/tags/v1.4.0",
        method: "GET",
      })
      .reply(404, JSON.stringify({ message: "Not Found" }));
    apiPool
      .intercept({
        path: "/repos/ye-sandbox/sideload-demo/releases",
        method: "POST",
      })
      .reply(
        201,
        JSON.stringify({
          id: 42,
          tag_name: "v1.4.0",
          name: "v1.4.0",
          body: "Sideload release 1.4.0",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/ye-sandbox/sideload-demo/releases/tag/v1.4.0",
          assets: [],
        }),
      );
    uploadsPool
      .intercept({
        path: "/repos/ye-sandbox/sideload-demo/releases/42/assets?name=sideload-demo.zip",
        method: "POST",
      })
      .reply(
        201,
        JSON.stringify({
          id: 100,
          name: "sideload-demo.zip",
          size: 22,
          content_type: "application/zip",
          browser_download_url:
            "https://github.com/ye-sandbox/sideload-demo/releases/download/v1.4.0/sideload-demo.zip",
        }),
      );

    const publishDeploy = await runDeploy({
      cwd: dir,
      store: "github",
      dryRun: false,
      publish: true,
      releaseNotes: "Sideload release 1.4.0",
      env,
      commandRunner: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
    });
    expect(publishDeploy.ok).toBe(true);
    expect(publishDeploy.status).toBe("PUBLISHED");

    apiPool
      .intercept({
        path: "/repos/ye-sandbox/sideload-demo/releases/tags/v1.4.0",
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          id: 42,
          tag_name: "v1.4.0",
          name: "v1.4.0",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/ye-sandbox/sideload-demo/releases/tag/v1.4.0",
          assets: [{ id: 100, name: "sideload-demo.zip", size: 22 }],
        }),
      );

    const statusEnv = await runStatus({
      cwd: dir,
      store: "github",
      tag: "v1.4.0",
      env,
    });
    expect(statusEnv.ok).toBe(true);
    expect(statusEnv.status).toBe("PUBLISHED");

    // Verify CLI parser accepts --stores github --tag v1.4.0
    const stdoutLines: string[] = [];
    const exitCode = await runCli(
      ["deploy", "--stores", "github", "--tag", "v1.4.0", "--dry-run", "--json"],
      {
        stdout: (chunk: string) => stdoutLines.push(chunk),
        stderr: () => {},
      },
      "0.0.0-test",
      dir,
    );
    // Dry-run without GITHUB_TOKEN in process.env fails cleanly with MISSING_CREDENTIALS JSON envelope
    const parsedCli = JSON.parse(stdoutLines.join("")) as Record<string, unknown>;
    expect(exitCode).toBe(1);
    expect(parsedCli.store).toBe("github");
    expect(parsedCli.errorCode).toBe("MISSING_CREDENTIALS");
  });
});
