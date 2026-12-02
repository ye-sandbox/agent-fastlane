import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPlayCredentialsReady,
  buildPlayTrackPayload,
  createPlayV3Client,
  exchangePlayAccessToken,
  normalizePlayReleaseNotes,
  normalizePlayStatus,
  PLAY_OAUTH_SCOPE,
  PlayAdapterError,
  type PlayAuthCredentials,
} from "../src/adapters/index.js";
import { loadValidatedEnv } from "../src/config/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-play-test-"));
  tempDirs.push(dir);
  return dir;
}

async function readMockBody(body: unknown): Promise<string> {
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString("utf8");
  }
  if (body !== null && typeof body === "object" && Symbol.asyncIterator in body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<unknown>) {
      if (typeof chunk === "string") {
        chunks.push(Buffer.from(chunk, "utf8"));
      } else if (chunk instanceof Uint8Array) {
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return "";
}

function createFakeZipBytes(): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0x50;
  bytes[1] = 0x4b;
  bytes[2] = 0x03;
  bytes[3] = 0x04;
  return bytes;
}

function createEphemeralServiceAccountJson(): string {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return JSON.stringify({
    type: "service_account",
    project_id: "afl-play-test",
    private_key_id: "play-key-1",
    private_key: privateKey,
    client_email: "play-bot@afl-play-test.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}

function createPlayCredentials(saJson: string): PlayAuthCredentials {
  return {
    ok: true,
    packageName: "com.example.playapp",
    serviceAccountJson: saJson,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Play Store v3 auth, helpers & dry-run", () => {
  it("fails fast when Play credentials are missing", () => {
    const env = loadValidatedEnv({ env: {} });
    expect(() => assertPlayCredentialsReady(env)).toThrowError(PlayAdapterError);
  });

  it("exchanges Service Account JWT with androidpublisher scope and caches token", async () => {
    const saJson = createEphemeralServiceAccountJson();
    let capturedAssertion = "";

    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(async (opts) => {
      const body = await readMockBody(opts.body);
      capturedAssertion = new URLSearchParams(body).get("assertion") ?? "";
      return {
        statusCode: 200,
        data: {
          access_token: "ya29.play-access-token",
          expires_in: 3600,
          token_type: "Bearer",
        },
      };
    });

    const token = await exchangePlayAccessToken(createPlayCredentials(saJson));
    expect(token.accessToken).toBe("ya29.play-access-token");

    const [, payloadPart] = capturedAssertion.split(".");
    const payload = JSON.parse(Buffer.from(payloadPart ?? "", "base64url").toString("utf8")) as {
      scope: string;
    };
    expect(payload.scope).toBe(PLAY_OAUTH_SCOPE);

    const client = createPlayV3Client({ credentials: createPlayCredentials(saJson) });
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.cached-play-token",
      expires_in: 3600,
    });
    expect((await client.getAccessToken()).accessToken).toBe("ya29.cached-play-token");
    expect((await client.getAccessToken()).accessToken).toBe("ya29.cached-play-token");
  });

  it("supports --dry-run for upload and track publish without outbound HTTP calls", async () => {
    const saJson = createEphemeralServiceAccountJson();
    const dir = createTempDir();
    const aabPath = join(dir, "app-release.aab");
    writeFileSync(aabPath, createFakeZipBytes());

    const client = createPlayV3Client({ credentials: createPlayCredentials(saJson) });

    const uploadDry = await client.uploadPackage({
      artifactPath: aabPath,
      artifactType: "aab",
      dryRun: true,
    });
    expect(uploadDry).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "upload",
      status: "DRY_RUN_OK",
      packageName: "com.example.playapp",
      artifactType: "aab",
      requestPreview: {
        method: "POST",
        url: "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/com.example.playapp/edits/{editId}/bundles?uploadType=media",
        headers: {
          Authorization: "Bearer [REDACTED]",
          "Content-Type": "application/octet-stream",
        },
        artifactPath: aabPath,
        byteLength: 64,
      },
    });

    const publishDry = await client.publishTrack({
      editId: "dry-run-edit",
      versionCode: 42,
      track: "production",
      userFraction: 0.2,
      releaseName: "1.4.2",
      releaseNotes: "Performance improvements",
      dryRun: true,
    });
    expect(publishDry).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "publish",
      status: "DRY_RUN_OK",
      track: "production",
      releaseStatus: "inProgress",
      userFraction: 0.2,
      requestPreview: {
        method: "PUT",
        url: "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.playapp/edits/dry-run-edit/tracks/production",
        body: {
          track: "production",
          releases: [
            {
              name: "1.4.2",
              versionCodes: ["42"],
              status: "inProgress",
              userFraction: 0.2,
              releaseNotes: [{ language: "en-US", text: "Performance improvements" }],
            },
          ],
        },
      },
    });
  });

  it("normalizes release notes and status helpers", () => {
    expect(normalizePlayReleaseNotes("  Fix crash  ")).toEqual([
      { language: "en-US", text: "Fix crash" },
    ]);
    expect(normalizePlayReleaseNotes({ "pt-BR": "Correções", "en-US": "Fixes" })).toEqual([
      { language: "pt-BR", text: "Correções" },
      { language: "en-US", text: "Fixes" },
    ]);
    expect(normalizePlayStatus("completed")).toBe("PUBLISHED");
    expect(normalizePlayStatus("inProgress")).toBe("IN_PROGRESS");
    expect(normalizePlayStatus("draft")).toBe("DRAFT");
    expect(normalizePlayStatus("halted")).toBe("HALTED");
    expect(() =>
      buildPlayTrackPayload({
        track: "production",
        versionCode: 1,
        releaseStatus: "completed",
        userFraction: 1.5,
      }),
    ).toThrowError(PlayAdapterError);
  });
});

describe("Play Store v3 edits, bundles, apks, tracks & status", () => {
  it("uploads .aab bundle, updates staged production track, and commits edit", async () => {
    const saJson = createEphemeralServiceAccountJson();
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.play-live-token",
      expires_in: 3600,
    });

    const playPool = getMockAgent().get("https://androidpublisher.googleapis.com");
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-1001" });

    playPool
      .intercept({
        path: "/upload/androidpublisher/v3/applications/com.example.playapp/edits/edit-1001/bundles?uploadType=media",
        method: "POST",
      })
      .reply(200, { versionCode: 105 });

    let capturedTrackBody = "";
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-1001/tracks/production",
        method: "PUT",
      })
      .reply(async (opts) => {
        capturedTrackBody = await readMockBody(opts.body);
        return { statusCode: 200, data: { track: "production" } };
      });

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-1001:commit",
        method: "POST",
      })
      .reply(200, { id: "edit-1001" });

    const client = createPlayV3Client({ credentials: createPlayCredentials(saJson) });
    const uploadResult = await client.uploadPackage({
      packageBytes: createFakeZipBytes(),
      artifactType: "aab",
    });

    expect(uploadResult).toEqual({
      ok: true,
      dryRun: false,
      stage: "upload",
      status: "UPLOADED",
      packageName: "com.example.playapp",
      artifactType: "aab",
      editId: "edit-1001",
      versionCode: 105,
      committedDraft: false,
    });

    const publishResult = await client.publishTrack({
      editId: uploadResult.editId ?? "",
      versionCode: uploadResult.versionCode ?? 0,
      track: "production",
      userFraction: 0.25,
      releaseName: "2.1.0",
      releaseNotes: "Release 2.1.0",
    });

    expect(JSON.parse(capturedTrackBody)).toEqual({
      track: "production",
      releases: [
        {
          name: "2.1.0",
          versionCodes: ["105"],
          status: "inProgress",
          userFraction: 0.25,
          releaseNotes: [{ language: "en-US", text: "Release 2.1.0" }],
        },
      ],
    });
    expect(publishResult).toMatchObject({
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "IN_PROGRESS",
      track: "production",
      releaseStatus: "inProgress",
      versionCode: 105,
      userFraction: 0.25,
    });
  });

  it("uploads .apk with commitDraft=true and cleans up edit on failure", async () => {
    const saJson = createEphemeralServiceAccountJson();
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.play-apk-token",
      expires_in: 3600,
    });

    const playPool = getMockAgent().get("https://androidpublisher.googleapis.com");
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-apk-1" });
    playPool
      .intercept({
        path: "/upload/androidpublisher/v3/applications/com.example.playapp/edits/edit-apk-1/apks?uploadType=media",
        method: "POST",
      })
      .reply(200, { versionCode: 88 });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-apk-1/tracks/internal",
        method: "PUT",
      })
      .reply(200, { track: "internal" });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-apk-1:commit",
        method: "POST",
      })
      .reply(200, { id: "edit-apk-1" });

    const client = createPlayV3Client({ credentials: createPlayCredentials(saJson) });
    const draft = await client.uploadPackage({
      packageBytes: createFakeZipBytes(),
      artifactType: "apk",
      track: "internal",
      commitDraft: true,
    });

    expect(draft).toMatchObject({
      ok: true,
      status: "UPLOADED",
      artifactType: "apk",
      versionCode: 88,
      committedDraft: true,
    });

    // Failure during upload triggers DELETE edit cleanup and maps 409 to VERSION_CONFLICT
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-fail-2" });
    playPool
      .intercept({
        path: "/upload/androidpublisher/v3/applications/com.example.playapp/edits/edit-fail-2/bundles?uploadType=media",
        method: "POST",
      })
      .reply(409, {
        error: {
          code: 409,
          message: "Version code 88 has already been used with token ya29.play-apk-token",
        },
      });
    let deletedEdit = false;
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-fail-2",
        method: "DELETE",
      })
      .reply(() => {
        deletedEdit = true;
        return { statusCode: 204, data: "" };
      });

    let caught: unknown;
    try {
      await client.uploadPackage({ packageBytes: createFakeZipBytes(), artifactType: "aab" });
    } catch (error) {
      caught = error;
    }

    expect(deletedEdit).toBe(true);
    expect(caught).toBeInstanceOf(PlayAdapterError);
    expect((caught as PlayAdapterError).code).toBe("VERSION_CONFLICT");
    expect((caught as PlayAdapterError).message).not.toContain("ya29.play-apk-token");
  });

  it("fetches track status and maps 404 to MISSING_FIRST_LISTING", async () => {
    const saJson = createEphemeralServiceAccountJson();
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.play-status-token",
      expires_in: 3600,
    });

    const playPool = getMockAgent().get("https://androidpublisher.googleapis.com");
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits",
        method: "POST",
      })
      .reply(200, { id: "edit-status-1" });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-status-1/tracks",
        method: "GET",
      })
      .reply(200, {
        tracks: [
          {
            track: "internal",
            releases: [{ name: "1.0.1", versionCodes: ["101"], status: "completed" }],
          },
          {
            track: "production",
            releases: [
              {
                name: "1.0.0",
                versionCodes: ["100"],
                status: "inProgress",
                userFraction: 0.5,
              },
            ],
          },
        ],
      });
    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits/edit-status-1",
        method: "DELETE",
      })
      .reply(204, "");

    const fixedMs = Date.UTC(2026, 11, 2, 10, 0, 0);
    const client = createPlayV3Client({
      credentials: createPlayCredentials(saJson),
      nowMs: () => fixedMs,
    });

    const status = await client.fetchStatus();
    expect(status).toEqual({
      ok: true,
      stage: "status",
      status: "IN_PROGRESS",
      packageName: "com.example.playapp",
      primaryTrack: "production",
      tracks: [
        {
          track: "internal",
          status: "completed",
          releaseName: "1.0.1",
          versionCodes: ["101"],
          userFraction: null,
        },
        {
          track: "production",
          status: "inProgress",
          releaseName: "1.0.0",
          versionCodes: ["100"],
          userFraction: 0.5,
        },
      ],
      checkedAt: "2026-12-02T10:00:00.000Z",
    });

    playPool
      .intercept({
        path: "/androidpublisher/v3/applications/com.example.playapp/edits",
        method: "POST",
      })
      .reply(404, { error: { code: 404, message: "Package not found" } });

    await expect(client.fetchStatus()).rejects.toMatchObject({
      code: "MISSING_FIRST_LISTING",
      actionRequired: "human",
    });
  });
});
