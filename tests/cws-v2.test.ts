import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertChromeCredentialsReady,
  CWS_OAUTH_SCOPE,
  CwsAdapterError,
  type CwsAuthCredentials,
  createCwsV2Client,
  createServiceAccountJwt,
  exchangeChromeAccessToken,
  normalizeCwsStatus,
  parseServiceAccountKey,
} from "../src/adapters/index.js";
import { loadValidatedEnv } from "../src/config/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-cws-test-"));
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
  // Minimal PK\x03\x04 local file header + padding (>= 22 bytes)
  const bytes = new Uint8Array(64);
  bytes[0] = 0x50;
  bytes[1] = 0x4b;
  bytes[2] = 0x03;
  bytes[3] = 0x04;
  return bytes;
}

function createEphemeralServiceAccount(): {
  readonly json: string;
  readonly publicKey: string;
  readonly privateKey: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const json = JSON.stringify({
    type: "service_account",
    project_id: "afl-test-project",
    private_key_id: "key-123",
    private_key: privateKey,
    client_email: "cws-bot@afl-test-project.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token",
  });
  return { json, publicKey, privateKey };
}

function createOAuthCredentials(
  overrides?: Partial<Extract<CwsAuthCredentials, { authMode: "oauth2" }>>,
): CwsAuthCredentials {
  return {
    ok: true,
    authMode: "oauth2",
    publisherId: "pub-12345",
    extensionId: "abcdefghijklmnopabcdefghijklmnop",
    clientId: "client-id-xyz",
    clientSecret: "super-secret-client-value",
    refreshToken: "1//super-secret-refresh-token",
    ...overrides,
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

describe("CWS v2 auth & listing guards", () => {
  it("fails fast with MISSING_FIRST_LISTING when CWS_EXTENSION_ID is absent", () => {
    const env = loadValidatedEnv({
      env: {
        CWS_PUBLISHER_ID: "pub-123",
        CWS_CLIENT_ID: "cid",
        CWS_CLIENT_SECRET: "csec",
        CWS_REFRESH_TOKEN: "rtok",
      },
    });

    let caught: unknown;
    try {
      assertChromeCredentialsReady(env, undefined, "upload");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CwsAdapterError);
    const adapterError = caught as CwsAdapterError;
    expect(adapterError.code).toBe("MISSING_FIRST_LISTING");
    expect(adapterError.actionRequired).toBe("agent");
    expect(adapterError.nextStep).toContain("agent-browser");
    expect(adapterError.stage).toBe("upload");
  });

  it("exchanges OAuth2 refresh token via MockAgent and caches until near expiry", async () => {
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.first-token-value",
      expires_in: 3600,
      token_type: "Bearer",
    });
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.refreshed-token-value",
      expires_in: 3600,
      token_type: "Bearer",
    });

    let currentMs = Date.UTC(2026, 10, 29, 17, 0, 0);
    const client = createCwsV2Client({
      credentials: createOAuthCredentials(),
      nowMs: () => currentMs,
    });

    const first = await client.getAccessToken();
    expect(first.accessToken).toBe("ya29.first-token-value");
    expect(first.expiresAt).toBe("2026-11-29T18:00:00.000Z");

    // Still valid (30 minutes elapsed): uses cached token with no extra HTTP call
    currentMs += 1_800_000;
    const cached = await client.getAccessToken();
    expect(cached.accessToken).toBe("ya29.first-token-value");

    // Within 60s expiry skew window: refreshes token
    currentMs += 1_750_000;
    const refreshed = await client.getAccessToken();
    expect(refreshed.accessToken).toBe("ya29.refreshed-token-value");
  });

  it("signs valid RS256 Service Account JWT via node:crypto and supports file path JSON", async () => {
    const { json, publicKey } = createEphemeralServiceAccount();
    const dir = createTempDir();
    const keyPath = join(dir, "service-account.json");
    writeFileSync(keyPath, json, "utf8");

    const parsed = parseServiceAccountKey(keyPath);
    const fixedMs = Date.UTC(2026, 10, 29, 12, 0, 0);
    const jwt = createServiceAccountJwt(parsed, { nowMs: fixedMs });

    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = JSON.parse(Buffer.from(encodedHeader ?? "", "base64url").toString("utf8")) as {
      alg: string;
      typ: string;
      kid?: string;
    };
    const payload = JSON.parse(Buffer.from(encodedPayload ?? "", "base64url").toString("utf8")) as {
      iss: string;
      scope: string;
      aud: string;
      iat: number;
      exp: number;
    };

    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: "key-123" });
    expect(payload).toEqual({
      iss: "cws-bot@afl-test-project.iam.gserviceaccount.com",
      scope: CWS_OAUTH_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      iat: Math.floor(fixedMs / 1_000),
      exp: Math.floor(fixedMs / 1_000) + 3_600,
    });

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(encodedSignature ?? "", "base64url"))).toBe(true);

    let capturedBody = "";
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(async (opts) => {
      capturedBody = await readMockBody(opts.body);
      return {
        statusCode: 200,
        data: {
          access_token: "ya29.service-account-token",
          expires_in: 3600,
          token_type: "Bearer",
        },
      };
    });

    const token = await exchangeChromeAccessToken({
      ok: true,
      authMode: "service_account",
      publisherId: "pub-12345",
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      serviceAccountJson: json,
    });

    expect(token.accessToken).toBe("ya29.service-account-token");
    expect(token.authMode).toBe("service_account");
    const params = new URLSearchParams(capturedBody);
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(params.get("assertion")?.split(".")).toHaveLength(3);
  });

  it("scrubs secrets from OAuth2 failures and invalid Service Account errors", async () => {
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(400, {
      error: "invalid_grant",
      error_description:
        "Token rejected for refresh=1//super-secret-refresh-token secret=super-secret-client-value",
    });

    const creds = createOAuthCredentials();
    let caught: unknown;
    try {
      await exchangeChromeAccessToken(creds);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CwsAdapterError);
    const err = caught as CwsAdapterError;
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.actionRequired).toBe("human");
    expect(err.message).not.toContain("1//super-secret-refresh-token");
    expect(err.message).not.toContain("super-secret-client-value");
    expect(err.message).toContain("[REDACTED]");

    expect(() =>
      parseServiceAccountKey(
        JSON.stringify({
          private_key: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
        }),
      ),
    ).toThrowError(CwsAdapterError);
  });
});

describe("CWS v2 :upload, :fetchStatus, :publish, and dry-run", () => {
  it("enforces dry-run safety for :upload and :publish without outbound HTTP mutations", async () => {
    const { json } = createEphemeralServiceAccount();
    const dir = createTempDir();
    const zipPath = join(dir, "chrome-ext.zip");
    writeFileSync(zipPath, createFakeZipBytes());

    const client = createCwsV2Client({
      credentials: {
        ok: true,
        authMode: "service_account",
        publisherId: "pub-999",
        extensionId: "ext-abc",
        serviceAccountJson: json,
      },
    });

    // No MockAgent interceptors registered: any network request would throw immediately.
    const uploadDryRun = await client.uploadPackage({
      artifactPath: zipPath,
      dryRun: true,
    });
    expect(uploadDryRun).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "upload",
      status: "DRY_RUN_OK",
      publisherId: "pub-999",
      extensionId: "ext-abc",
      authMode: "service_account",
      polledAttempts: 0,
      requestPreview: {
        method: "POST",
        url: "https://chromewebstore.googleapis.com/upload/v2/publishers/pub-999/items/ext-abc:upload",
        headers: {
          Authorization: "Bearer [REDACTED]",
          "Content-Type": "application/zip",
        },
        artifactPath: zipPath,
        byteLength: 64,
      },
    });

    const publishDryRun = await client.publishItem({
      publishTarget: "trustedTesters",
      deployPercentage: 25,
      dryRun: true,
    });
    expect(publishDryRun).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "publish",
      status: "DRY_RUN_OK",
      requestedPublishTarget: "trustedTesters",
      publishType: "DEFAULT_PUBLISH",
      requestPreview: {
        method: "POST",
        url: "https://chromewebstore.googleapis.com/v2/publishers/pub-999/items/ext-abc:publish",
        headers: {
          Authorization: "Bearer [REDACTED]",
          "Content-Type": "application/json",
        },
        body: {
          publishType: "DEFAULT_PUBLISH",
          deployInfos: [{ deployPercentage: 25 }],
        },
      },
    });
    expect(publishDryRun.warnings[0]).toContain("Trusted Testers");
  });

  it("uploads .zip package and polls :fetchStatus when uploadState is IN_PROGRESS", async () => {
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.upload-access-token",
      expires_in: 3600,
    });

    const cwsPool = getMockAgent().get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({
        path: "/upload/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:upload",
        method: "POST",
        headers: {
          authorization: "Bearer ya29.upload-access-token",
          "content-type": "application/zip",
        },
      })
      .reply(200, {
        name: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
        itemId: "abcdefghijklmnopabcdefghijklmnop",
        crxVersion: "1.4.0",
        uploadState: "IN_PROGRESS",
      });

    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:fetchStatus",
        method: "GET",
        headers: { authorization: "Bearer ya29.upload-access-token" },
      })
      .reply(200, {
        lastAsyncUploadState: "IN_PROGRESS",
      });

    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:fetchStatus",
        method: "GET",
        headers: { authorization: "Bearer ya29.upload-access-token" },
      })
      .reply(200, {
        lastAsyncUploadState: "SUCCEEDED",
      });

    const delays: number[] = [];
    const client = createCwsV2Client({
      credentials: createOAuthCredentials(),
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await client.uploadPackage({
      packageBytes: createFakeZipBytes(),
      pollIntervalMs: 50,
      maxPollAttempts: 3,
    });

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "upload",
      status: "UPLOADED",
      publisherId: "pub-12345",
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      authMode: "oauth2",
      crxVersion: "1.4.0",
      uploadState: "SUCCEEDED",
      resourceName: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
      polledAttempts: 2,
    });
    expect(delays).toEqual([50, 50]);
  });

  it("fetches and normalizes item status across CWS v2 revision states", async () => {
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.status-access-token",
      expires_in: 3600,
    });

    const cwsPool = getMockAgent().get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:fetchStatus",
        method: "GET",
      })
      .reply(503, { error: { code: 503, message: "Backend unavailable" } });
    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:fetchStatus",
        method: "GET",
      })
      .reply(200, {
        name: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
        itemId: "abcdefghijklmnopabcdefghijklmnop",
        lastAsyncUploadState: "SUCCEEDED",
        takenDown: false,
        warned: true,
        publishedItemRevisionStatus: {
          state: "PUBLISHED",
          distributionChannels: [{ crxVersion: "1.3.0", deployPercentage: 100 }],
        },
        submittedItemRevisionStatus: {
          state: "PENDING_REVIEW",
          distributionChannels: [{ crxVersion: "1.4.0" }],
        },
      });

    const fixedMs = Date.UTC(2026, 10, 29, 17, 10, 0);
    const client = createCwsV2Client({
      credentials: createOAuthCredentials(),
      sleep: async () => undefined,
      nowMs: () => fixedMs,
    });

    const status = await client.fetchStatus();
    expect(status).toEqual({
      ok: true,
      stage: "status",
      status: "PENDING_REVIEW",
      publisherId: "pub-12345",
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      resourceName: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
      lastAsyncUploadState: "SUCCEEDED",
      takenDown: false,
      warned: true,
      publishedState: "PUBLISHED",
      publishedVersion: "1.3.0",
      publishedDeployPercentage: 100,
      submittedState: "PENDING_REVIEW",
      submittedVersion: "1.4.0",
      checkedAt: "2026-11-29T17:10:00.000Z",
    });

    expect(
      normalizeCwsStatus({
        publisherId: "p",
        extensionId: "e",
        checkedAt: "2026-11-29T17:10:00.000Z",
        raw: { takenDown: true },
      }).status,
    ).toBe("TAKEN_DOWN");
  });

  it("publishes via :publish and maps 404/401/400 errors with scrubbed tokens", async () => {
    const oauthPool = getMockAgent().get("https://oauth2.googleapis.com");
    oauthPool.intercept({ path: "/token", method: "POST" }).reply(200, {
      access_token: "ya29.publish-secret-token",
      expires_in: 3600,
    });

    let capturedPublishBody = "";
    const cwsPool = getMockAgent().get("https://chromewebstore.googleapis.com");
    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:publish",
        method: "POST",
        headers: { authorization: "Bearer ya29.publish-secret-token" },
      })
      .reply(async (opts) => {
        capturedPublishBody = await readMockBody(opts.body);
        return {
          statusCode: 200,
          data: {
            name: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
            itemId: "abcdefghijklmnopabcdefghijklmnop",
            state: "PENDING_REVIEW",
          },
        };
      });

    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:publish",
        method: "POST",
      })
      .reply(404, {
        error: {
          code: 404,
          status: "NOT_FOUND",
          message: "Item not found using Bearer ya29.publish-secret-token",
        },
      });

    cwsPool
      .intercept({
        path: "/v2/publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop:publish",
        method: "POST",
      })
      .reply(400, {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message:
            "Privacy policy compliance check failed in dashboard; token ya29.publish-secret-token",
        },
      });

    const client = createCwsV2Client({
      credentials: createOAuthCredentials(),
    });

    const published = await client.publishItem({
      publishTarget: "default",
      publishType: "STAGED_PUBLISH",
      deployPercentage: 50,
      skipReview: false,
    });

    expect(JSON.parse(capturedPublishBody)).toEqual({
      publishType: "STAGED_PUBLISH",
      deployInfos: [{ deployPercentage: 50 }],
      skipReview: false,
    });
    expect(published).toEqual({
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "PENDING_REVIEW",
      publisherId: "pub-12345",
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      authMode: "oauth2",
      requestedPublishTarget: "default",
      publishType: "STAGED_PUBLISH",
      state: "PENDING_REVIEW",
      resourceName: "publishers/pub-12345/items/abcdefghijklmnopabcdefghijklmnop",
      warnings: [],
    });

    let notFoundErr: unknown;
    try {
      await client.publishItem();
    } catch (error) {
      notFoundErr = error;
    }
    expect(notFoundErr).toBeInstanceOf(CwsAdapterError);
    expect((notFoundErr as CwsAdapterError).code).toBe("MISSING_FIRST_LISTING");
    expect((notFoundErr as CwsAdapterError).actionRequired).toBe("agent");
    expect((notFoundErr as CwsAdapterError).nextStep).toContain("agent-browser");
    expect((notFoundErr as CwsAdapterError).message).not.toContain("ya29.publish-secret-token");

    let rejectedErr: unknown;
    try {
      await client.publishItem();
    } catch (error) {
      rejectedErr = error;
    }
    expect(rejectedErr).toBeInstanceOf(CwsAdapterError);
    expect((rejectedErr as CwsAdapterError).code).toBe("PUBLISH_REJECTED");
    expect((rejectedErr as CwsAdapterError).actionRequired).toBe("human");
    expect((rejectedErr as CwsAdapterError).message).not.toContain("ya29.publish-secret-token");
  });

  it("rejects missing or non-zip artifacts before making network requests", async () => {
    const dir = createTempDir();
    const badFile = join(dir, "not-a-zip.zip");
    writeFileSync(badFile, "plain text content that is definitely not a zip archive", "utf8");

    const client = createCwsV2Client({
      credentials: createOAuthCredentials(),
    });

    await expect(
      client.uploadPackage({ artifactPath: join(dir, "missing.zip") }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_NOT_FOUND",
      stage: "upload",
      actionRequired: "agent",
    });

    await expect(client.uploadPackage({ artifactPath: badFile })).rejects.toMatchObject({
      code: "INVALID_ARTIFACT",
      stage: "upload",
      actionRequired: "agent",
    });
  });
});
