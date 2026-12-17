import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPlayV3Client, type PlayAuthCredentials } from "../src/adapters/index.js";
import { runMetadata } from "../src/metadata/index.js";
import { loadAndValidatePlayMetadata } from "../src/preflight/metadata.js";
import { getMockAgent } from "./setup.js";

function createMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function createPlayTestCredentials(): PlayAuthCredentials {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const saJson = JSON.stringify({
    type: "service_account",
    client_email: "play-bot@example.iam.gserviceaccount.com",
    private_key: pem,
  });
  return {
    ok: true,
    packageName: "com.example.app",
    serviceAccountJson: saJson,
  };
}

describe("Google Play v3 metadata & images sync", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "afl-play-meta-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports dryRun diffing without making outbound HTTP calls", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/play/en-US");
    mkdirSync(join(localeDir, "images/phoneScreenshots"), { recursive: true });
    writeFileSync(join(localeDir, "title.txt"), "My App");
    writeFileSync(join(localeDir, "short_description.txt"), "Short desc");
    writeFileSync(join(localeDir, "images/phoneScreenshots/01.png"), createMinimalPng(1080, 1920));

    const { locales } = loadAndValidatePlayMetadata({ cwd: root, metadataDir: "metadata/play" });
    const client = createPlayV3Client({ credentials: createPlayTestCredentials() });

    const res = await client.syncMetadata({ locales, dryRun: true });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.status).toBe("DRY_RUN_OK");
    expect(res.committed).toBe(false);
    expect(res.localesUpdated).toBe(1);
    expect(res.imagesUploaded).toBe(1);
    expect(res.diffs[0]?.changedFields).toEqual(["title", "shortDescription"]);
  });

  it("syncs changed listings and images inside a transactional edit and commits", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/play/en-US");
    mkdirSync(join(localeDir, "images/phoneScreenshots"), { recursive: true });
    writeFileSync(join(localeDir, "title.txt"), "New Title");
    writeFileSync(join(localeDir, "short_description.txt"), "Short desc");
    const pngBytes = createMinimalPng(1080, 1920);
    writeFileSync(join(localeDir, "images/phoneScreenshots/01.png"), pngBytes);

    const { locales } = loadAndValidatePlayMetadata({ cwd: root, metadataDir: "metadata/play" });
    const mockAgent = getMockAgent();

    const oauthPool = mockAgent.get("https://oauth2.googleapis.com");
    oauthPool
      .intercept({ path: "/token", method: "POST" })
      .reply(
        200,
        { access_token: "play-access-token", expires_in: 3600, token_type: "Bearer" },
        { headers: { "content-type": "application/json" } },
      );

    const playPool = mockAgent.get("https://androidpublisher.googleapis.com");
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-123" }, { headers: { "content-type": "application/json" } });

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits/edit-123/listings",
        method: "GET",
      })
      .reply(
        200,
        {
          listings: [
            {
              language: "en-US",
              title: "Old Title",
              shortDescription: "Short desc",
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits/edit-123/listings/en-US",
        method: "PUT",
      })
      .reply(
        200,
        { language: "en-US", title: "New Title", shortDescription: "Short desc" },
        { headers: { "content-type": "application/json" } },
      );

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits/edit-123/listings/en-US/phoneScreenshots",
        method: "GET",
      })
      .reply(
        200,
        {
          images: [{ id: "stale-img-1", sha256: "deadbeef" }],
        },
        { headers: { "content-type": "application/json" } },
      );

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits/edit-123/listings/en-US/phoneScreenshots/stale-img-1",
        method: "DELETE",
      })
      .reply(204, "");

    playPool
      .intercept({
        path: "/upload/androidpublisher/v3/applications/com.example.app/edits/edit-123/listings/en-US/phoneScreenshots?uploadType=media",
        method: "POST",
      })
      .reply(
        200,
        {
          image: { id: "new-img-1", sha256: locales[0]?.images.phoneScreenshots?.[0]?.info.sha256 },
        },
        { headers: { "content-type": "application/json" } },
      );

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.app/edits/edit-123:commit",
        method: "POST",
      })
      .reply(200, { id: "edit-123" }, { headers: { "content-type": "application/json" } });

    const client = createPlayV3Client({ credentials: createPlayTestCredentials() });
    const res = await client.syncMetadata({ locales });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("METADATA_SYNCED");
    expect(res.committed).toBe(true);
    expect(res.localesUpdated).toBe(1);
    expect(res.imagesDeleted).toBe(1);
    expect(res.imagesUploaded).toBe(1);
    expect(res.diffs[0]?.listingAction).toBe("update");
    expect(res.diffs[0]?.changedFields).toEqual(["title"]);
  });

  it("runs `metadata sync --dry-run` via runMetadata returning canonical envelope", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/play/en-US");
    mkdirSync(localeDir, { recursive: true });
    writeFileSync(join(localeDir, "title.txt"), "My App");

    const creds = createPlayTestCredentials();
    writeFileSync(
      join(root, "agent-fastlane.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "my-app",
        framework: "android",
        packageManager: "pnpm",
        stores: {
          play: {
            enabled: true,
            artifactPath: "app-release.aab",
            packageName: "com.example.app",
            metadataDir: "metadata/play",
          },
        },
      }),
    );

    const envelope = await runMetadata({
      cwd: root,
      subcommand: "sync",
      store: "play",
      dryRun: true,
      env: {
        PLAY_PACKAGE_NAME: "com.example.app",
        PLAY_SERVICE_ACCOUNT_JSON: creds.serviceAccountJson,
      },
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("metadata");
    expect(envelope.stage).toBe("metadata");
    expect(envelope.status).toBe("DRY_RUN_OK");
    expect(envelope.errorCode).toBeNull();
  });
});
