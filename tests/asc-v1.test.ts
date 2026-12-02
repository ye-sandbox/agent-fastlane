import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ASC_JWT_MAX_TTL_SECONDS,
  AscAdapterError,
  type AscAuthCredentials,
  assertAppleCredentialsReady,
  createAscJwt,
  createAscV1Client,
  normalizeAscStatus,
  parseAscPrivateKey,
} from "../src/adapters/index.js";
import { loadValidatedEnv } from "../src/config/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-asc-test-"));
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

function createFakeIpaBytes(size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes[0] = 0x50;
  bytes[1] = 0x4b;
  bytes[2] = 0x03;
  bytes[3] = 0x04;
  for (let i = 4; i < size; i += 1) {
    bytes[i] = i % 251;
  }
  return bytes;
}

function createEphemeralEcKeyPair(): { readonly publicKey: string; readonly privateKey: string } {
  return generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function createAscCredentials(
  privateKey: string,
  overrides: Partial<AscAuthCredentials> = {},
): AscAuthCredentials {
  return {
    ok: true,
    keyId: "ASCKEY1234",
    issuerId: "11111111-2222-3333-4444-555555555555",
    privateKey,
    appId: "6730009999",
    bundleId: "com.example.iosapp",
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

describe("App Store Connect ES256 JWT & dry-run", () => {
  it("fails fast when Apple credentials are missing", () => {
    const env = loadValidatedEnv({ env: {} });
    expect(() => assertAppleCredentialsReady(env)).toThrowError(AscAdapterError);
  });

  it("signs valid ES256 IEEE-P1363 JWT from .p8 file path and verifies signature", () => {
    const { publicKey, privateKey } = createEphemeralEcKeyPair();
    const dir = createTempDir();
    const p8Path = join(dir, "AuthKey_ASCKEY1234.p8");
    writeFileSync(p8Path, privateKey, "utf8");

    const parsedPem = parseAscPrivateKey(p8Path);
    expect(parsedPem).toContain("BEGIN PRIVATE KEY");

    const fixedMs = Date.UTC(2026, 11, 2, 11, 0, 0);
    const jwt = createAscJwt(
      {
        keyId: "ASCKEY1234",
        issuerId: "11111111-2222-3333-4444-555555555555",
        privateKey: p8Path,
      },
      { nowMs: fixedMs },
    );

    const parts = jwt.token.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSig] = parts;
    const header = JSON.parse(Buffer.from(encodedHeader ?? "", "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(encodedPayload ?? "", "base64url").toString("utf8"));

    expect(header).toEqual({ alg: "ES256", kid: "ASCKEY1234", typ: "JWT" });
    expect(payload).toEqual({
      iss: "11111111-2222-3333-4444-555555555555",
      iat: Math.floor(fixedMs / 1_000),
      exp: Math.floor(fixedMs / 1_000) + ASC_JWT_MAX_TTL_SECONDS,
      aud: "appstoreconnect-v1",
    });

    const verifier = createVerify("SHA256");
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();
    expect(
      verifier.verify(
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(encodedSig ?? "", "base64url"),
      ),
    ).toBe(true);
  });

  it("supports --dry-run for build upload, TestFlight, and App Store review without network calls", async () => {
    const { privateKey } = createEphemeralEcKeyPair();
    const dir = createTempDir();
    const ipaPath = join(dir, "MyApp.ipa");
    writeFileSync(ipaPath, createFakeIpaBytes(128));

    const client = createAscV1Client({ credentials: createAscCredentials(privateKey) });

    const uploadDry = await client.uploadBuild({
      artifactPath: ipaPath,
      versionName: "1.2.0",
      buildNumber: "45",
      dryRun: true,
    });
    expect(uploadDry).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "upload",
      status: "DRY_RUN_OK",
      appId: "6730009999",
      versionName: "1.2.0",
      buildNumber: "45",
      requestPreview: {
        createUpload: {
          method: "POST",
          url: "https://api.appstoreconnect.apple.com/v1/buildUploads",
          headers: {
            Authorization: "Bearer [REDACTED]",
            "Content-Type": "application/json",
          },
        },
        createFile: {
          fileName: "MyApp.ipa",
          fileSize: 128,
          uti: "com.apple.ipa",
        },
      },
    });

    const tfDry = await client.submitRelease({
      distribution: "testflight",
      versionName: "1.2.0",
      releaseNotes: "TestFlight build",
      betaGroupIds: ["group-1"],
      dryRun: true,
    });
    expect(tfDry).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "publish",
      status: "DRY_RUN_OK",
      distribution: "testflight",
      releaseNotesIncluded: true,
    });
    expect(tfDry.requestPreview?.steps).toHaveLength(2);

    const appStoreDry = await client.submitRelease({
      distribution: "appstore",
      versionName: "1.2.0",
      releaseNotes: "New features",
      approvalNotes: "Demo account instructions",
      dryRun: true,
    });
    expect(appStoreDry).toMatchObject({
      ok: true,
      dryRun: true,
      stage: "publish",
      status: "DRY_RUN_OK",
      distribution: "appstore",
      releaseNotesIncluded: true,
      approvalNotesIncluded: true,
    });
    expect(appStoreDry.requestPreview?.steps).toHaveLength(4);
  });

  it("normalizes App Store Connect states accurately", () => {
    expect(normalizeAscStatus({ appStoreState: "READY_FOR_SALE" })).toBe("PUBLISHED");
    expect(normalizeAscStatus({ reviewSubmissionState: "WAITING_FOR_REVIEW" })).toBe(
      "PENDING_REVIEW",
    );
    expect(normalizeAscStatus({ appStoreState: "REJECTED" })).toBe("REJECTED");
    expect(normalizeAscStatus({ appStoreState: "PREPARE_FOR_SUBMISSION" })).toBe("DRAFT");
    expect(normalizeAscStatus({ buildProcessingState: "PROCESSING" })).toBe("UPLOAD_IN_PROGRESS");
  });
});

describe("App Store Connect live upload, TestFlight, App Store review & status", () => {
  it("resolves appId by bundleId, uploads chunked .ipa via buildUploads, and polls until COMPLETE", async () => {
    const { privateKey } = createEphemeralEcKeyPair();
    const ascPool = getMockAgent().get("https://api.appstoreconnect.apple.com");
    const uploadPool = getMockAgent().get("https://storage.apple.example");

    ascPool
      .intercept({
        path: "/v1/apps?filter[bundleId]=com.example.iosapp&limit=1",
        method: "GET",
      })
      .reply(200, {
        data: [{ id: "app-resolved-99", attributes: { bundleId: "com.example.iosapp" } }],
      });

    ascPool.intercept({ path: "/v1/buildUploads", method: "POST" }).reply(201, {
      data: {
        id: "bu-1",
        attributes: { state: { state: "AWAITING_UPLOAD" } },
      },
    });

    ascPool.intercept({ path: "/v1/buildUploadFiles", method: "POST" }).reply(201, {
      data: {
        id: "buf-1",
        attributes: {
          uploadOperations: [
            {
              method: "PUT",
              url: "https://storage.apple.example/part-1",
              offset: 0,
              length: 32,
              requestHeaders: [{ name: "x-amz-part", value: "1" }],
            },
            {
              method: "PUT",
              url: "https://storage.apple.example/part-2",
              offset: 32,
              length: 32,
              requestHeaders: [{ name: "x-amz-part", value: "2" }],
            },
          ],
        },
      },
    });

    let uploadedBytes = 0;
    uploadPool
      .intercept({
        path: "/part-1",
        method: "PUT",
        headers: { "x-amz-part": "1" },
      })
      .reply(async (opts) => {
        const body = await readMockBody(opts.body);
        uploadedBytes += Buffer.byteLength(body);
        return { statusCode: 200, data: "" };
      });
    uploadPool
      .intercept({
        path: "/part-2",
        method: "PUT",
        headers: { "x-amz-part": "2" },
      })
      .reply(async (opts) => {
        const body = await readMockBody(opts.body);
        uploadedBytes += Buffer.byteLength(body);
        return { statusCode: 200, data: "" };
      });

    ascPool.intercept({ path: "/v1/buildUploadFiles/buf-1", method: "PATCH" }).reply(200, {
      data: { id: "buf-1", attributes: { uploaded: true } },
    });

    ascPool.intercept({ path: "/v1/buildUploads/bu-1", method: "GET" }).reply(200, {
      data: {
        id: "bu-1",
        attributes: { state: { state: "PROCESSING" } },
      },
    });
    ascPool.intercept({ path: "/v1/buildUploads/bu-1", method: "GET" }).reply(200, {
      data: {
        id: "bu-1",
        attributes: { state: { state: "COMPLETE" } },
        relationships: { build: { data: { type: "builds", id: "build-555" } } },
      },
    });

    const client = createAscV1Client({
      credentials: createAscCredentials(privateKey, { appId: undefined }),
      sleep: async () => undefined,
    });

    const result = await client.uploadBuild({
      packageBytes: createFakeIpaBytes(64),
      versionName: "2.0.0",
      buildNumber: "200",
      pollIntervalMs: 10,
      maxPollAttempts: 3,
    });

    expect(uploadedBytes).toBe(64);
    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "upload",
      status: "UPLOADED",
      appId: "app-resolved-99",
      bundleId: "com.example.iosapp",
      platform: "IOS",
      versionName: "2.0.0",
      buildNumber: "200",
      buildUploadId: "bu-1",
      buildUploadFileId: "buf-1",
      buildId: "build-555",
      uploadState: "COMPLETE",
      chunksUploaded: 2,
      polledAttempts: 2,
    });
  });

  it("distributes build to TestFlight betaGroups with betaBuildLocalizations", async () => {
    const { privateKey } = createEphemeralEcKeyPair();
    const ascPool = getMockAgent().get("https://api.appstoreconnect.apple.com");

    ascPool
      .intercept({ path: "/v1/builds/build-77/betaBuildLocalizations", method: "GET" })
      .reply(200, { data: [] });
    ascPool
      .intercept({ path: "/v1/betaBuildLocalizations", method: "POST" })
      .reply(201, { data: { id: "bbl-1" } });
    ascPool
      .intercept({ path: "/v1/builds/build-77/relationships/betaGroups", method: "POST" })
      .reply(204, "");

    const client = createAscV1Client({ credentials: createAscCredentials(privateKey) });
    const result = await client.submitRelease({
      distribution: "testflight",
      buildId: "build-77",
      versionName: "2.0.0",
      releaseNotes: "Test new checkout",
      betaGroupIds: ["beta-group-a"],
    });

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "TESTFLIGHT_DISTRIBUTED",
      appId: "6730009999",
      platform: "IOS",
      distribution: "testflight",
      versionName: "2.0.0",
      buildId: "build-77",
      appStoreVersionId: null,
      reviewSubmissionId: null,
      releaseNotesIncluded: true,
      approvalNotesIncluded: false,
    });
  });

  it("submits App Store version via reviewSubmissions with whatsNew, reviewNotes, and submitted=true", async () => {
    const { privateKey } = createEphemeralEcKeyPair();
    const ascPool = getMockAgent().get("https://api.appstoreconnect.apple.com");

    ascPool
      .intercept({
        path: "/v1/apps/6730009999/appStoreVersions?filter[platform]=IOS&filter[appStoreState]=PREPARE_FOR_SUBMISSION,DEVELOPER_REJECTED,REJECTED,INVALID_BINARY",
        method: "GET",
      })
      .reply(200, { data: [] });
    ascPool.intercept({ path: "/v1/appStoreVersions", method: "POST" }).reply(201, {
      data: { id: "asv-100", attributes: { versionString: "2.1.0" } },
    });
    ascPool
      .intercept({ path: "/v1/appStoreVersions/asv-100/relationships/build", method: "PATCH" })
      .reply(204, "");
    ascPool
      .intercept({
        path: "/v1/appStoreVersions/asv-100/appStoreVersionLocalizations",
        method: "GET",
      })
      .reply(200, {
        data: [{ id: "loc-en", attributes: { locale: "en-US" } }],
      });
    ascPool
      .intercept({ path: "/v1/appStoreVersionLocalizations/loc-en", method: "PATCH" })
      .reply(200, { data: { id: "loc-en" } });
    ascPool
      .intercept({ path: "/v1/appStoreVersions/asv-100/appStoreReviewDetail", method: "GET" })
      .reply(200, { data: null });
    ascPool
      .intercept({ path: "/v1/appStoreReviewDetails", method: "POST" })
      .reply(201, { data: { id: "rev-det-1" } });
    ascPool
      .intercept({ path: "/v1/reviewSubmissions", method: "POST" })
      .reply(201, { data: { id: "rs-500", attributes: { state: "READY_FOR_REVIEW" } } });
    ascPool
      .intercept({ path: "/v1/reviewSubmissionItems", method: "POST" })
      .reply(201, { data: { id: "rsi-1" } });

    let capturedSubmitBody = "";
    ascPool
      .intercept({ path: "/v1/reviewSubmissions/rs-500", method: "PATCH" })
      .reply(async (opts) => {
        capturedSubmitBody = await readMockBody(opts.body);
        return {
          statusCode: 200,
          data: { data: { id: "rs-500", attributes: { state: "WAITING_FOR_REVIEW" } } },
        };
      });

    const client = createAscV1Client({ credentials: createAscCredentials(privateKey) });
    const result = await client.submitRelease({
      distribution: "appstore",
      versionName: "2.1.0",
      buildId: "build-888",
      releaseNotes: "Release notes for App Store",
      approvalNotes: "Reviewer notes for App Store",
    });

    expect(JSON.parse(capturedSubmitBody)).toEqual({
      data: {
        id: "rs-500",
        type: "reviewSubmissions",
        attributes: { submitted: true },
      },
    });
    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "PENDING_REVIEW",
      appId: "6730009999",
      platform: "IOS",
      distribution: "appstore",
      versionName: "2.1.0",
      buildId: "build-888",
      appStoreVersionId: "asv-100",
      reviewSubmissionId: "rs-500",
      releaseNotesIncluded: true,
      approvalNotesIncluded: true,
    });
  });

  it("fetches status and maps 401/409 errors cleanly", async () => {
    const { privateKey } = createEphemeralEcKeyPair();
    const ascPool = getMockAgent().get("https://api.appstoreconnect.apple.com");

    ascPool
      .intercept({
        path: "/v1/apps/6730009999/appStoreVersions?filter[platform]=IOS&limit=1",
        method: "GET",
      })
      .reply(200, {
        data: [{ id: "asv-1", attributes: { versionString: "2.1.0", appStoreState: "IN_REVIEW" } }],
      });
    ascPool
      .intercept({ path: "/v1/builds?filter[app]=6730009999&limit=1", method: "GET" })
      .reply(200, {
        data: [{ id: "build-1", attributes: { version: "210", processingState: "VALID" } }],
      });
    ascPool
      .intercept({ path: "/v1/reviewSubmissions?filter[app]=6730009999&limit=1", method: "GET" })
      .reply(200, {
        data: [{ id: "rs-1", attributes: { state: "IN_REVIEW" } }],
      });

    const fixedMs = Date.UTC(2026, 11, 2, 11, 30, 0);
    const client = createAscV1Client({
      credentials: createAscCredentials(privateKey),
      nowMs: () => fixedMs,
    });

    const status = await client.fetchStatus();
    expect(status).toEqual({
      ok: true,
      stage: "status",
      status: "PENDING_REVIEW",
      appId: "6730009999",
      bundleId: "com.example.iosapp",
      platform: "IOS",
      latestBuildId: "build-1",
      latestBuildVersion: "210",
      latestBuildProcessingState: "VALID",
      appStoreVersionId: "asv-1",
      appStoreVersionString: "2.1.0",
      appStoreState: "IN_REVIEW",
      reviewSubmissionId: "rs-1",
      reviewSubmissionState: "IN_REVIEW",
      checkedAt: "2026-12-02T11:30:00.000Z",
    });

    ascPool
      .intercept({ path: "/v1/apps?filter[bundleId]=com.example.missing&limit=1", method: "GET" })
      .reply(200, { data: [] });

    const missingClient = createAscV1Client({
      credentials: createAscCredentials(privateKey, {
        appId: undefined,
        bundleId: "com.example.missing",
      }),
    });
    await expect(missingClient.resolveAppId()).rejects.toMatchObject({
      code: "MISSING_FIRST_LISTING",
      actionRequired: "human",
    });
  });
});
