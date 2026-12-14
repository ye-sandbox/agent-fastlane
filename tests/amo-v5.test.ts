import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AMO_JWT_MAX_TTL_SECONDS,
  AmoAdapterError,
  type AmoAuthCredentials,
  assertAmoAddonId,
  assertFirefoxCredentialsReady,
  createAmoJwt,
  createAmoV5Client,
  normalizeAmoReleaseNotes,
  normalizeAmoStatus,
} from "../src/adapters/index.js";
import { loadValidatedEnv } from "../src/config/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-amo-test-"));
  tempDirs.push(dir);
  return dir;
}

function createFakeZipBytes(marker = "test"): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0x50;
  bytes[1] = 0x4b;
  bytes[2] = 0x03;
  bytes[3] = 0x04;
  const encoded = Buffer.from(marker, "utf8");
  bytes.set(encoded.subarray(0, 16), 30);
  return bytes;
}

function createAmoCredentials(overrides?: Partial<AmoAuthCredentials>): AmoAuthCredentials {
  return {
    ok: true,
    apiKey: "user:123456:789",
    apiSecret: "super-secret-amo-signing-key-value",
    addonId: "zircon@ye-sandbox.dev",
    ...overrides,
  };
}

async function readMockBody(body: unknown): Promise<string> {
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString("utf8");
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body).toString("utf8");
  }
  if (body instanceof Blob) {
    return body.text();
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return new Response(body).text();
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("AMO v5 auth, credentials & HS256 JWT", () => {
  it("fails fast with MISSING_CREDENTIALS when AMO_API_KEY or AMO_API_SECRET is absent", () => {
    const env = loadValidatedEnv({
      env: {
        AMO_API_KEY: "user:111:222",
      },
    });

    let caught: unknown;
    try {
      assertFirefoxCredentialsReady(env, undefined, "upload");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const adapterError = caught as AmoAdapterError;
    expect(adapterError.code).toBe("MISSING_CREDENTIALS");
    expect(adapterError.actionRequired).toBe("human");
    expect(adapterError.stage).toBe("upload");
    expect(adapterError.details).toEqual({ missingKeys: ["AMO_API_SECRET"] });
  });

  it("fails with MISSING_ADDON_ID when addonId is omitted for version/status calls", () => {
    let caught: unknown;
    try {
      assertAmoAddonId(undefined, "publish");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const adapterError = caught as AmoAdapterError;
    expect(adapterError.code).toBe("MISSING_ADDON_ID");
    expect(adapterError.actionRequired).toBe("agent");
    expect(adapterError.stage).toBe("publish");
  });

  it("signs valid HS256 JWT tokens with iss, jti, iat, exp <= 300s via node:crypto", () => {
    const credentials = createAmoCredentials();
    const fixedMs = Date.UTC(2026, 10, 29, 17, 30, 0);
    const jwtResult = createAmoJwt(credentials, {
      nowMs: fixedMs,
      jti: "fixed-jti-nonce",
    });

    expect(jwtResult.issuer).toBe(credentials.apiKey);
    expect(jwtResult.jti).toBe("fixed-jti-nonce");
    expect(jwtResult.expiresInSeconds).toBe(AMO_JWT_MAX_TTL_SECONDS);
    expect(jwtResult.issuedAt).toBe("2026-11-29T17:30:00.000Z");
    expect(jwtResult.expiresAt).toBe("2026-11-29T17:35:00.000Z");

    const parts = jwtResult.token.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSignature] = parts;

    const header = JSON.parse(Buffer.from(encodedHeader ?? "", "base64url").toString("utf8")) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(Buffer.from(encodedPayload ?? "", "base64url").toString("utf8")) as {
      iss: string;
      jti: string;
      iat: number;
      exp: number;
    };

    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: credentials.apiKey,
      jti: "fixed-jti-nonce",
      iat: Math.floor(fixedMs / 1_000),
      exp: Math.floor(fixedMs / 1_000) + 300,
    });

    const expectedSignature = createHmac("sha256", credentials.apiSecret)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest("base64url");
    expect(encodedSignature).toBe(expectedSignature);
  });

  it("rejects HS256 JWT lifetimes exceeding 300 seconds", () => {
    const credentials = createAmoCredentials();
    expect(() => createAmoJwt(credentials, { expiresInSeconds: 301 })).toThrowError(
      AmoAdapterError,
    );
  });
});

describe("AMO v5 upload & polling", () => {
  it("uploads multipart .zip with JWT header and polls until processed=true", async () => {
    const dir = createTempDir();
    const xpiPath = join(dir, "zircon-firefox.zip");
    writeFileSync(xpiPath, createFakeZipBytes("firefox-pkg"));

    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    let capturedAuthHeader = "";
    let capturedContentType = "";
    let capturedUploadBody = "";

    amoPool.intercept({ path: "/api/v5/addons/upload/", method: "POST" }).reply(async (opts) => {
      const headers = opts.headers as Record<string, string>;
      capturedAuthHeader = headers.authorization ?? headers.Authorization ?? "";
      capturedContentType = headers["content-type"] ?? headers["Content-Type"] ?? "";
      capturedUploadBody = await readMockBody(opts.body);
      return {
        statusCode: 201,
        data: JSON.stringify({
          uuid: "upload-uuid-123",
          channel: "unlisted",
          processed: false,
          submitted: false,
          valid: false,
          version: null,
        }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    });

    amoPool
      .intercept({ path: "/api/v5/addons/upload/upload-uuid-123/", method: "GET" })
      .reply(200, {
        uuid: "upload-uuid-123",
        channel: "unlisted",
        processed: true,
        submitted: false,
        valid: true,
        version: "1.4.0",
        validation: {
          errors: 0,
          warnings: 1,
          notices: 0,
          messages: [
            {
              type: "warning",
              id: ["VALIDATION_WARNING"],
              message: "Minor manifest warning",
              file: "manifest.json",
              line: 4,
            },
          ],
        },
      });

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
      sleep: async () => undefined,
    });

    const result = await client.uploadPackage({
      artifactPath: xpiPath,
      channel: "unlisted",
      pollIntervalMs: 0,
      maxPollAttempts: 3,
    });

    expect(capturedAuthHeader).toMatch(/^JWT [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(capturedContentType).toContain("multipart/form-data");
    expect(capturedUploadBody).toContain('name="channel"');
    expect(capturedUploadBody).toContain("unlisted");
    expect(capturedUploadBody).toContain('name="upload"');
    expect(capturedUploadBody).toContain('filename="zircon-firefox.zip"');

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "upload",
      status: "UPLOADED",
      channel: "unlisted",
      uuid: "upload-uuid-123",
      processed: true,
      valid: true,
      version: "1.4.0",
      validationErrorCount: 0,
      validationWarningCount: 1,
      findings: [
        {
          type: "warning",
          id: ["VALIDATION_WARNING"],
          message: "Minor manifest warning",
          file: "manifest.json",
          line: 4,
        },
      ],
      polledAttempts: 1,
    });
  });

  it("throws UPLOAD_FAILED with validation findings when processed=true and valid=false", async () => {
    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    amoPool.intercept({ path: "/api/v5/addons/upload/", method: "POST" }).reply(201, {
      uuid: "upload-uuid-bad",
      channel: "listed",
      processed: true,
      valid: false,
      version: "1.4.0",
      validation: {
        errors: 1,
        warnings: 0,
        messages: [
          {
            type: "error",
            id: ["MANIFEST_FIELD_REQUIRED"],
            message: "browser_specific_settings.gecko.id is required",
            file: "manifest.json",
            line: 1,
          },
        ],
      },
    });

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
      sleep: async () => undefined,
    });

    let caught: unknown;
    try {
      await client.uploadPackage({
        packageBytes: createFakeZipBytes(),
        channel: "listed",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const err = caught as AmoAdapterError;
    expect(err.code).toBe("UPLOAD_FAILED");
    expect(err.actionRequired).toBe("agent");
    expect(err.details.validationErrorCount).toBe(1);
    expect(Array.isArray(err.details.findings)).toBe(true);
  });

  it("throws UPLOAD_TIMEOUT when AMO processing never finishes within maxPollAttempts", async () => {
    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    amoPool.intercept({ path: "/api/v5/addons/upload/", method: "POST" }).reply(202, {
      uuid: "upload-uuid-slow",
      channel: "listed",
      processed: false,
      valid: false,
    });

    amoPool
      .intercept({ path: "/api/v5/addons/upload/upload-uuid-slow/", method: "GET" })
      .reply(200, {
        uuid: "upload-uuid-slow",
        channel: "listed",
        processed: false,
        valid: false,
      })
      .times(2);

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
      sleep: async () => undefined,
    });

    let caught: unknown;
    try {
      await client.uploadPackage({
        packageBytes: createFakeZipBytes(),
        pollIntervalMs: 0,
        maxPollAttempts: 2,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const err = caught as AmoAdapterError;
    expect(err.code).toBe("UPLOAD_TIMEOUT");
    expect(err.details.polledAttempts).toBe(2);
  });
});

describe("AMO v5 version submission, source-code.zip & notes", () => {
  it("submits multipart version with source-code.zip, release_notes, and approval_notes", async () => {
    const dir = createTempDir();
    const sourceZipPath = join(dir, "source-code.zip");
    writeFileSync(sourceZipPath, createFakeZipBytes("clean-source"));

    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    let capturedContentType = "";
    let capturedBody = "";
    let capturedPatchContentType = "";
    let capturedPatchBody = "";

    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/",
        method: "POST",
      })
      .reply(async (opts) => {
        const headers = opts.headers as Record<string, string>;
        capturedContentType = headers["content-type"] ?? headers["Content-Type"] ?? "";
        capturedBody = await readMockBody(opts.body);
        return {
          statusCode: 201,
          data: JSON.stringify({
            id: 987654,
            version: "1.4.0",
            channel: "listed",
            approval_notes: "Build with pnpm install && pnpm build:firefox (Node 24).",
            file: {
              id: 555,
              status: "awaiting_review",
            },
            edit_url: "https://addons.mozilla.org/developers/addon/zircon/versions/987654",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/987654/",
        method: "PATCH",
      })
      .reply(async (opts) => {
        const headers = opts.headers as Record<string, string>;
        capturedPatchContentType = headers["content-type"] ?? headers["Content-Type"] ?? "";
        capturedPatchBody = await readMockBody(opts.body);
        return {
          statusCode: 200,
          data: JSON.stringify({
            id: 987654,
            version: "1.4.0",
            channel: "listed",
            release_notes: { "en-US": "Bug fixes and Manifest V3 updates." },
            approval_notes: "Build with pnpm install && pnpm build:firefox (Node 24).",
            file: {
              id: 555,
              status: "awaiting_review",
            },
            edit_url: "https://addons.mozilla.org/developers/addon/zircon/versions/987654",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
    });

    const result = await client.createVersion({
      uploadUuid: "upload-uuid-123",
      channel: "listed",
      requiresSourceArchive: true,
      sourceArchivePath: sourceZipPath,
      releaseNotes: "Bug fixes and Manifest V3 updates.",
      approvalNotes: "Build with pnpm install && pnpm build:firefox (Node 24).",
    });

    expect(capturedContentType).toContain("multipart/form-data");
    expect(capturedBody).toContain('name="upload"');
    expect(capturedBody).toContain("upload-uuid-123");
    expect(capturedBody).toContain('name="source"');
    expect(capturedBody).toContain('filename="source-code.zip"');
    expect(capturedBody).not.toContain('name="release_notes"');
    expect(capturedBody).toContain('name="approval_notes"');
    expect(capturedBody).toContain("Build with pnpm install && pnpm build:firefox (Node 24).");

    expect(capturedPatchContentType).toContain("application/json");
    expect(JSON.parse(capturedPatchBody)).toEqual({
      release_notes: { "en-US": "Bug fixes and Manifest V3 updates." },
    });

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      stage: "publish",
      status: "PENDING_REVIEW",
      addonId: "zircon@ye-sandbox.dev",
      channel: "listed",
      uploadUuid: "upload-uuid-123",
      versionId: 987654,
      version: "1.4.0",
      fileStatus: "awaiting_review",
      hasSourceArchive: true,
      releaseNotes: { "en-US": "Bug fixes and Manifest V3 updates." },
      approvalNotesIncluded: true,
      editUrl: "https://addons.mozilla.org/developers/addon/zircon/versions/987654",
    });
  });

  it("submits application/json when requiresSourceArchive is false and no source archive is attached", async () => {
    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    let capturedContentType = "";
    let capturedJsonBody = "";

    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/",
        method: "POST",
      })
      .reply(async (opts) => {
        const headers = opts.headers as Record<string, string>;
        capturedContentType = headers["content-type"] ?? headers["Content-Type"] ?? "";
        capturedJsonBody = await readMockBody(opts.body);
        return {
          statusCode: 201,
          data: JSON.stringify({
            id: 112233,
            version: "1.4.1",
            channel: "unlisted",
            file: { status: "public" },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
    });

    const result = await client.createVersion({
      uploadUuid: "upload-uuid-unlisted",
      channel: "unlisted",
      requiresSourceArchive: false,
      releaseNotes: { "en-US": "Internal release", "pt-BR": "Lancamento interno" },
    });

    expect(capturedContentType).toBe("application/json");
    expect(JSON.parse(capturedJsonBody)).toEqual({
      upload: "upload-uuid-unlisted",
      release_notes: { "en-US": "Internal release", "pt-BR": "Lancamento interno" },
    });
    expect(result.status).toBe("UNLISTED_APPROVED");
    expect(result.hasSourceArchive).toBe(false);
  });

  it("fails with SOURCE_ARCHIVE_MISSING when requiresSourceArchive=true without sourceArchivePath", async () => {
    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
    });

    let caught: unknown;
    try {
      await client.createVersion({
        uploadUuid: "upload-uuid-123",
        requiresSourceArchive: true,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const err = caught as AmoAdapterError;
    expect(err.code).toBe("SOURCE_ARCHIVE_MISSING");
    expect(err.stage).toBe("publish");
    expect(err.actionRequired).toBe("agent");
  });

  it("fails with INVALID_SOURCE_ARCHIVE when source-code.zip has non-ZIP bytes", async () => {
    const dir = createTempDir();
    const badZipPath = join(dir, "source-code.zip");
    writeFileSync(badZipPath, "not-a-zip-file", "utf8");

    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
    });

    let caught: unknown;
    try {
      await client.createVersion({
        uploadUuid: "upload-uuid-123",
        requiresSourceArchive: true,
        sourceArchivePath: badZipPath,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmoAdapterError);
    const err = caught as AmoAdapterError;
    expect(err.code).toBe("INVALID_SOURCE_ARCHIVE");
  });

  it("supports createAddon endpoint (/api/v5/addons/addon/) with source-code.zip and notes", async () => {
    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    let capturedBody = "";

    amoPool
      .intercept({
        path: "/api/v5/addons/addon/",
        method: "POST",
      })
      .reply(async (opts) => {
        capturedBody = await readMockBody(opts.body);
        return {
          statusCode: 201,
          data: JSON.stringify({
            id: 42,
            guid: "new-addon@ye-sandbox.dev",
            slug: "new-addon",
            status: "incomplete",
            latest_unlisted_version: {
              id: 777,
              version: "0.1.0",
              channel: "unlisted",
              file: { status: "awaiting_review" },
            },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const client = createAmoV5Client({
      credentials: createAmoCredentials({ addonId: undefined }),
    });

    const result = await client.createAddon({
      uploadUuid: "upload-uuid-new",
      channel: "unlisted",
      requiresSourceArchive: true,
      sourceBytes: createFakeZipBytes("new-addon-source"),
      releaseNotes: "Initial unlisted release",
      approvalNotes: "Built with Vite",
    });

    expect(capturedBody).toContain('name="source"');
    expect(capturedBody).toContain('name="version"');
    expect(capturedBody).toContain("upload-uuid-new");
    expect(result.addonId).toBe("new-addon@ye-sandbox.dev");
    expect(result.versionId).toBe(777);
    expect(result.channel).toBe("unlisted");
  });

  it("normalizes release_notes strings and locale maps cleanly", () => {
    expect(normalizeAmoReleaseNotes("  Shipped v1.2  ")).toEqual({ "en-US": "Shipped v1.2" });
    expect(normalizeAmoReleaseNotes("   ")).toBeNull();
    expect(normalizeAmoReleaseNotes({ "en-US": "Hello", "pt-BR": "  " })).toEqual({
      "en-US": "Hello",
    });
  });
});

describe("AMO v5 dry-run, status & secret scrubbing", () => {
  it("enforces dry-run safety on uploadPackage and createVersion without making HTTP calls", async () => {
    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
    });

    const uploadDryRun = await client.uploadPackage({
      packageBytes: createFakeZipBytes("dry-pkg"),
      fileName: "ext.zip",
      channel: "listed",
      dryRun: true,
    });

    expect(uploadDryRun.dryRun).toBe(true);
    expect(uploadDryRun.status).toBe("DRY_RUN_OK");
    expect(uploadDryRun.requestPreview?.headers.Authorization).toBe("JWT [REDACTED]");
    expect(uploadDryRun.requestPreview?.url).toBe(
      "https://addons.mozilla.org/api/v5/addons/upload/",
    );

    const versionDryRun = await client.createVersion({
      uploadUuid: "dry-run-placeholder-uuid",
      channel: "listed",
      requiresSourceArchive: true,
      sourceBytes: createFakeZipBytes("dry-src"),
      releaseNotes: "Dry run notes",
      approvalNotes: "Build instructions",
      dryRun: true,
    });

    expect(versionDryRun.dryRun).toBe(true);
    expect(versionDryRun.status).toBe("DRY_RUN_OK");
    expect(versionDryRun.hasSourceArchive).toBe(true);
    expect(versionDryRun.requestPreview?.headers.Authorization).toBe("JWT [REDACTED]");
    expect(JSON.stringify(versionDryRun)).not.toContain("super-secret-amo-signing-key-value");
    expect(JSON.stringify(versionDryRun)).not.toContain("user:123456:789");
  });

  it("fetches and normalizes add-on status", async () => {
    const amoPool = getMockAgent().get("https://addons.mozilla.org");
    amoPool
      .intercept({
        path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/",
        method: "GET",
      })
      .reply(200, {
        id: 1001,
        guid: "zircon@ye-sandbox.dev",
        slug: "zircon-extension",
        status: "public",
        is_disabled: false,
        is_listed: true,
        current_version: {
          id: 2002,
          version: "1.4.0",
          file: { status: "public" },
        },
        latest_unlisted_version: null,
      });

    const fixedMs = Date.UTC(2026, 10, 29, 18, 0, 0);
    const client = createAmoV5Client({
      credentials: createAmoCredentials(),
      nowMs: () => fixedMs,
    });

    const status = await client.fetchStatus();
    expect(status).toEqual({
      ok: true,
      stage: "status",
      status: "PUBLISHED",
      addonId: "zircon@ye-sandbox.dev",
      slug: "zircon-extension",
      guid: "zircon@ye-sandbox.dev",
      addonStatus: "public",
      isDisabled: false,
      isListed: true,
      currentVersion: "1.4.0",
      currentFileStatus: "public",
      latestUnlistedVersion: null,
      latestUnlistedFileStatus: null,
      checkedAt: "2026-11-29T18:00:00.000Z",
    });

    const pendingNormalized = normalizeAmoStatus({
      addonId: "zircon@ye-sandbox.dev",
      checkedAt: "2026-11-29T18:00:00.000Z",
      raw: {
        status: "nominated",
        is_disabled: false,
        current_version: { version: "1.5.0", file: { status: "awaiting_review" } },
      },
    });
    expect(pendingNormalized.status).toBe("PENDING_REVIEW");
  });

  it("maps HTTP 401/404/409/429 and scrubs all AMO keys, secrets, and JWTs from errors", async () => {
    const credentials = createAmoCredentials();
    const client = createAmoV5Client({
      credentials,
      sleep: async () => undefined,
    });
    const amoPool = getMockAgent().get("https://addons.mozilla.org");

    const leakedJwt = createAmoJwt(credentials).token;

    // 401 with echoed key/secret/JWT in error payload
    amoPool
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(401, {
        detail: `Invalid JWT ${leakedJwt} for key ${credentials.apiKey} secret ${credentials.apiSecret}`,
      });

    let err401: unknown;
    try {
      await client.fetchStatus();
    } catch (error) {
      err401 = error;
    }

    expect(err401).toBeInstanceOf(AmoAdapterError);
    const authErr = err401 as AmoAdapterError;
    expect(authErr.code).toBe("AUTH_FAILED");
    expect(authErr.actionRequired).toBe("human");
    expect(authErr.message).not.toContain(credentials.apiKey);
    expect(authErr.message).not.toContain(credentials.apiSecret);
    expect(authErr.message).not.toContain(leakedJwt);
    expect(authErr.message).toContain("[REDACTED]");

    // 404 -> ADDON_NOT_FOUND
    amoPool
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(404, { detail: "Not found." });

    await expect(client.fetchStatus()).rejects.toMatchObject({
      code: "ADDON_NOT_FOUND",
      actionRequired: "human",
      statusCode: 404,
    });

    // 409 -> VERSION_CONFLICT
    amoPool
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/versions/", method: "POST" })
      .reply(409, { non_field_errors: ["Version 1.4.0 already exists."] });

    await expect(
      client.createVersion({
        uploadUuid: "uuid-dup",
        requiresSourceArchive: false,
      }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      actionRequired: "agent",
      statusCode: 409,
    });

    // 429 on GET retries up to 3 times and surfaces RATE_LIMITED
    amoPool
      .intercept({ path: "/api/v5/addons/addon/zircon%40ye-sandbox.dev/", method: "GET" })
      .reply(429, { detail: "Request was throttled." }, { headers: { "retry-after": "0" } })
      .times(3);

    await expect(client.fetchStatus()).rejects.toMatchObject({
      code: "RATE_LIMITED",
      actionRequired: "agent",
      statusCode: 429,
    });
  });

  it("maps timeout and network transport errors cleanly", async () => {
    const timeoutClient = createAmoV5Client({
      credentials: createAmoCredentials(),
      timeoutMs: 5_000,
      fetchImpl: async (_input, init) => {
        const err = new DOMException("Timeout", "TimeoutError");
        if (init?.signal?.aborted) {
          throw err;
        }
        throw err;
      },
      sleep: async () => undefined,
    });

    await expect(timeoutClient.fetchStatus()).rejects.toMatchObject({
      code: "TIMEOUT_ERROR",
      stage: "status",
      actionRequired: "agent",
    });

    const networkClient = createAmoV5Client({
      credentials: createAmoCredentials(),
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
      sleep: async () => undefined,
    });

    await expect(networkClient.fetchStatus()).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      stage: "status",
      actionRequired: "agent",
    });
  });
});
