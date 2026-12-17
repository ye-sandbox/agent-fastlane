import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertEdgeCredentialsReady,
  createEdgeV1Client,
  EDGE_API_BASE_URL,
  EdgeAdapterError,
  type EdgeAuthCredentials,
  normalizeEdgeStatus,
} from "../src/adapters/index.js";
import { loadValidatedEnv, resolveEdgeCredentials } from "../src/config/index.js";
import { runDeploy } from "../src/deploy/index.js";
import { createEnvelope, scrubString } from "../src/envelope.js";
import { runInit } from "../src/init/index.js";
import { runPreflight } from "../src/preflight/index.js";
import { runStatus } from "../src/status/index.js";
import { getMockAgent } from "./setup.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "afl-edge-test-"));
  tempDirs.push(dir);
  return dir;
}

function createMinimalZipBytes(): Buffer {
  return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
}

function createSampleCredentials(): EdgeAuthCredentials {
  return {
    ok: true,
    clientId: "edge-client-id-123",
    apiKey: "edge-api-key-secret-value",
    productId: "12345678-1234-1234-1234-1234567890ab",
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

describe("edge-v1 config, credentials, and scrubbing", () => {
  it("resolves EDGE_* credentials from validated env and falls back to storeConfig.productId", () => {
    const env = loadValidatedEnv({
      env: {
        EDGE_CLIENT_ID: "client-abc",
        EDGE_API_KEY: "api-key-xyz",
      },
    });

    const missing = resolveEdgeCredentials(env);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errorCode).toBe("MISSING_CREDENTIALS");
      expect(missing.missingKeys).toEqual(["EDGE_PRODUCT_ID"]);
    }

    const withConfig = resolveEdgeCredentials(env, {
      enabled: true,
      artifactPath: "dist/edge.zip",
      manifestPath: "dist/manifest.json",
      productId: "prod-from-config",
    });
    expect(withConfig).toEqual({
      ok: true,
      clientId: "client-abc",
      apiKey: "api-key-xyz",
      productId: "prod-from-config",
    });
  });

  it("throws EdgeAdapterError when credentials are incomplete", () => {
    const env = loadValidatedEnv({ env: {} });
    expect(() => assertEdgeCredentialsReady(env)).toThrow(EdgeAdapterError);
  });

  it("scrubs ApiKey headers and EDGE_* secrets from strings and envelopes", () => {
    expect(scrubString("Authorization: ApiKey my-super-secret-key")).toBe(
      "Authorization: ApiKey [REDACTED]",
    );
    expect(scrubString("EDGE_API_KEY=super-secret-value")).toBe("EDGE_API_KEY=[REDACTED]");

    const envelope = createEnvelope({
      ok: false,
      command: "deploy",
      store: "edge",
      stage: "upload",
      status: "FAILED",
      actionRequired: "human",
      errorCode: "AUTH_FAILED",
      nextStep: "Check EDGE_API_KEY=secret123",
      details: {
        authorization: "ApiKey secret123",
        apiKey: "secret123",
      },
    });

    expect(envelope.nextStep).toBe("Check EDGE_API_KEY=[REDACTED]");
    expect(envelope.details.authorization).toBe("[REDACTED]");
    expect(envelope.details.apiKey).toBe("[REDACTED]");
  });

  it("normalizes Edge operation status values", () => {
    expect(normalizeEdgeStatus("Succeeded")).toBe("PUBLISHED");
    expect(normalizeEdgeStatus("InProgress")).toBe("IN_PROGRESS");
    expect(normalizeEdgeStatus("Failed")).toBe("FAILED");
    expect(normalizeEdgeStatus(undefined)).toBe("READY");
  });
});

describe("edge-v1 adapter with MockAgent", () => {
  it("supports dry-run upload and publish previews without outbound HTTP calls", async () => {
    const credentials = createSampleCredentials();
    const client = createEdgeV1Client({ credentials });

    const uploadPreview = await client.upload({
      packageBytes: createMinimalZipBytes(),
      dryRun: true,
    });
    expect(uploadPreview.ok).toBe(true);
    expect(uploadPreview.dryRun).toBe(true);
    expect(uploadPreview.status).toBe("DRY_RUN_OK");
    expect(uploadPreview.requestPreview?.headers.Authorization).toBe("ApiKey [REDACTED]");
    expect(uploadPreview.requestPreview?.headers["X-ClientID"]).toBe("[REDACTED]");
    expect(uploadPreview.requestPreview?.url).toBe(
      `${EDGE_API_BASE_URL}/v1/products/${credentials.productId}/submissions/draft/package`,
    );

    const publishPreview = await client.publish({
      notes: "Testing release notes",
      dryRun: true,
    });
    expect(publishPreview.ok).toBe(true);
    expect(publishPreview.dryRun).toBe(true);
    expect(publishPreview.status).toBe("DRY_RUN_OK");
    expect(publishPreview.requestPreview?.body).toEqual({ notes: "Testing release notes" });
  });

  it("uploads package, polls Location operationId until Succeeded, and publishes submission", async () => {
    const credentials = createSampleCredentials();
    const mockAgent = getMockAgent();
    const pool = mockAgent.get(EDGE_API_BASE_URL);

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/draft/package`,
        method: "POST",
        headers: {
          authorization: `ApiKey ${credentials.apiKey}`,
          "x-clientid": credentials.clientId,
          "content-type": "application/zip",
        },
      })
      .reply(202, "", {
        headers: {
          location: "op-upload-123",
        },
      });

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/draft/package/operations/op-upload-123`,
        method: "GET",
      })
      .reply(200, {
        id: "op-upload-123",
        status: "InProgress",
      });

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/draft/package/operations/op-upload-123`,
        method: "GET",
      })
      .reply(200, {
        id: "op-upload-123",
        status: "Succeeded",
      });

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions`,
        method: "POST",
        headers: {
          authorization: `ApiKey ${credentials.apiKey}`,
          "x-clientid": credentials.clientId,
          "content-type": "application/json",
        },
      })
      .reply(202, "", {
        headers: {
          location: `/v1/products/${credentials.productId}/submissions/operations/op-publish-456`,
        },
      });

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/operations/op-publish-456`,
        method: "GET",
      })
      .reply(200, {
        id: "op-publish-456",
        status: "Succeeded",
        message: "Submission queued for certification",
      });

    const client = createEdgeV1Client({
      credentials,
      sleep: async () => {},
    });

    const uploadResult = await client.upload({
      packageBytes: createMinimalZipBytes(),
      pollIntervalMs: 0,
      maxPollAttempts: 5,
    });
    expect(uploadResult.status).toBe("UPLOADED");
    expect(uploadResult.operationId).toBe("op-upload-123");
    expect(uploadResult.polledAttempts).toBe(2);

    const publishResult = await client.publish({
      notes: "Automated release",
      pollIntervalMs: 0,
      maxPollAttempts: 5,
    });
    expect(publishResult.status).toBe("PENDING_REVIEW");
    expect(publishResult.operationId).toBe("op-publish-456");
    expect(publishResult.operationStatus).toBe("Succeeded");
  });

  it("maps 401/403 and 404 responses to AUTH_FAILED and MISSING_FIRST_LISTING without leaking secrets", async () => {
    const credentials = createSampleCredentials();
    const mockAgent = getMockAgent();
    const pool = mockAgent.get(EDGE_API_BASE_URL);

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/draft/package`,
        method: "POST",
      })
      .reply(401, {
        message: `Unauthorized for ApiKey ${credentials.apiKey}`,
      });

    pool
      .intercept({
        path: `/v1/products/${credentials.productId}/submissions/operations/missing-op`,
        method: "GET",
      })
      .reply(404, {
        message: "Product not found",
      });

    const client = createEdgeV1Client({
      credentials,
      sleep: async () => {},
    });

    await expect(client.upload({ packageBytes: createMinimalZipBytes() })).rejects.toMatchObject({
      errorCode: "AUTH_FAILED",
      statusCode: 401,
    });

    try {
      await client.fetchStatus({ operationId: "missing-op", kind: "publish" });
      expect.unreachable("Expected 404 to throw EdgeAdapterError");
    } catch (error) {
      expect(error).toBeInstanceOf(EdgeAdapterError);
      if (error instanceof EdgeAdapterError) {
        expect(error.errorCode).toBe("MISSING_FIRST_LISTING");
        expect(error.statusCode).toBe(404);
      }
    }
  });
});

describe("edge-v1 CLI command integration (init, preflight, deploy, status)", () => {
  it("runs init, preflight, deploy (--dry-run and --publish), and status for edge", async () => {
    const cwd = createTempDir();
    const distDir = join(cwd, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "edge-demo-ext",
        scripts: {
          build: "echo ok",
        },
        devDependencies: {
          vite: "^6.0.0",
        },
      }),
    );
    writeFileSync(
      join(distDir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Edge Demo Extension",
        version: "1.0.0",
        description: "Demo extension for Edge Add-ons.",
        icons: {
          "16": "icon16.png",
          "48": "icon48.png",
          "128": "icon128.png",
        },
      }),
    );
    writeFileSync(join(distDir, "icon16.png"), "png");
    writeFileSync(join(distDir, "icon48.png"), "png");
    writeFileSync(join(distDir, "icon128.png"), "png");
    writeFileSync(join(cwd, "edge.zip"), createMinimalZipBytes());

    const initResult = runInit({ cwd, store: "edge", dryRun: false, force: true });
    expect(initResult.ok).toBe(true);
    const generatedConfig = JSON.parse(
      readFileSync(join(cwd, "agent-fastlane.config.json"), "utf8"),
    ) as { stores: { edge?: Record<string, unknown> } };
    expect(generatedConfig.stores.edge).toBeDefined();

    // Point artifactPath to edge.zip and set privacyPolicyUrl for preflight + deploy
    writeFileSync(
      join(cwd, "agent-fastlane.config.json"),
      JSON.stringify({
        ...generatedConfig,
        privacyPolicyUrl: "https://example.com/privacy",
        stores: {
          edge: {
            ...generatedConfig.stores.edge,
            artifactPath: "edge.zip",
          },
        },
      }),
    );

    const mockAgent = getMockAgent();
    const privacyPool = mockAgent.get("https://example.com");
    privacyPool.intercept({ path: "/privacy", method: "HEAD" }).reply(200, "");

    const env = {
      EDGE_CLIENT_ID: "edge-client-1",
      EDGE_API_KEY: "edge-secret-1",
      EDGE_PRODUCT_ID: "prod-1",
    };

    const preflightEnvelope = await runPreflight({
      cwd,
      store: "edge",
      dryRun: true,
      env,
      sleep: async () => {},
    });
    expect(preflightEnvelope.ok).toBe(true);
    expect(preflightEnvelope.store).toBe("edge");

    // Dry-run deploy
    privacyPool.intercept({ path: "/privacy", method: "HEAD" }).reply(200, "");
    const dryDeployEnvelope = await runDeploy({
      cwd,
      store: "edge",
      dryRun: true,
      publish: true,
      env,
      sleep: async () => {},
    });
    expect(dryDeployEnvelope.ok).toBe(true);
    expect(dryDeployEnvelope.status).toBe("DRY_RUN_OK");

    // Live mocked deploy + publish
    const edgePool = mockAgent.get(EDGE_API_BASE_URL);
    edgePool
      .intercept({
        path: "/v1/products/prod-1/submissions/draft/package",
        method: "POST",
      })
      .reply(202, "", { headers: { location: "op-up-1" } });
    edgePool
      .intercept({
        path: "/v1/products/prod-1/submissions/draft/package/operations/op-up-1",
        method: "GET",
      })
      .reply(200, { id: "op-up-1", status: "Succeeded" });
    edgePool
      .intercept({
        path: "/v1/products/prod-1/submissions",
        method: "POST",
      })
      .reply(202, "", { headers: { location: "op-pub-1" } });
    edgePool
      .intercept({
        path: "/v1/products/prod-1/submissions/operations/op-pub-1",
        method: "GET",
      })
      .reply(200, { id: "op-pub-1", status: "Succeeded" });
    privacyPool.intercept({ path: "/privacy", method: "HEAD" }).reply(200, "");

    const liveDeployEnvelope = await runDeploy({
      cwd,
      store: "edge",
      dryRun: false,
      publish: true,
      env,
      pollIntervalMs: 0,
      maxPollAttempts: 3,
      sleep: async () => {},
    });
    expect(liveDeployEnvelope.ok).toBe(true);
    expect(liveDeployEnvelope.stage).toBe("publish");
    expect(liveDeployEnvelope.status).toBe("PENDING_REVIEW");

    // Status
    const statusEnvelope = await runStatus({
      cwd,
      store: "edge",
      env,
      sleep: async () => {},
    });
    expect(statusEnvelope.ok).toBe(true);
    expect(statusEnvelope.store).toBe("edge");
    expect(statusEnvelope.status).toBe("READY");
  });
});
