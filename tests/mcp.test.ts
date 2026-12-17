import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliEnvelope,
  CliEnvelopeSchema,
  createEnvelope,
  createMcpServer,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_PARSE_ERROR,
  MCP_PROTOCOL_VERSION,
  startMcpStdioServer,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "afl-mcp-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("MCP server wrapper", () => {
  it("handles initialize, notifications/initialized, and ping", async () => {
    const server = createMcpServer({ serverVersion: "0.1.0-test" });

    const initResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(initResp).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-fastlane", version: "0.1.0-test" },
      },
    });

    const defaultVersionResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(defaultVersionResp).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: { protocolVersion: MCP_PROTOCOL_VERSION },
    });

    const notificationResp = await server.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notificationResp).toBeNull();

    const pingResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: "ping-1",
      method: "ping",
    });
    expect(pingResp).toEqual({
      jsonrpc: "2.0",
      id: "ping-1",
      result: {},
    });
  });

  it("lists all four core tools with strict input and canonical envelope output schemas", async () => {
    const server = createMcpServer();
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/list",
    });

    expect(response).not.toBeNull();
    if (!response || "error" in response) {
      throw new Error("Expected success response for tools/list");
    }

    const result = response.result as {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        outputSchema: {
          properties?: Record<string, unknown>;
          required?: string[];
        };
      }>;
    };

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "fastlane_init",
      "fastlane_preflight",
      "fastlane_deploy",
      "fastlane_status",
    ]);

    for (const tool of result.tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(tool.outputSchema.required).toEqual(
        expect.arrayContaining([
          "ok",
          "command",
          "store",
          "stage",
          "status",
          "actionRequired",
          "errorCode",
          "nextStep",
          "details",
        ]),
      );
    }
  });

  it("invokes real runInit via fastlane_init and returns canonical CliEnvelope", async () => {
    const projectDir = createTempDir();
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({
        name: "sample-ext",
        version: "1.0.0",
        devDependencies: { wxt: "^0.19.0" },
      }),
      "utf8",
    );

    const server = createMcpServer({ defaultCwd: projectDir });
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "fastlane_init",
        arguments: {
          store: "chrome,firefox",
          dryRun: true,
        },
      },
    });

    expect(response).not.toBeNull();
    if (!response || "error" in response) {
      throw new Error("Expected success response for fastlane_init");
    }

    const toolResult = response.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent: CliEnvelope;
      isError: boolean;
    };

    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toHaveLength(1);
    expect(toolResult.content[0]?.type).toBe("text");

    const parsedEnvelope = CliEnvelopeSchema.parse(toolResult.structuredContent);
    expect(parsedEnvelope.ok).toBe(true);
    expect(parsedEnvelope.command).toBe("init");
    expect(parsedEnvelope.store).toBe("chrome,firefox");
    expect(parsedEnvelope.stage).toBe("config");
    expect(JSON.parse(toolResult.content[0]?.text ?? "{}")).toEqual(parsedEnvelope);
  });

  it("delegates fastlane_preflight, fastlane_deploy, and fastlane_status to core handlers", async () => {
    const preflightSpy = vi.fn(async () =>
      createEnvelope({
        ok: true,
        command: "preflight",
        store: "play",
        stage: "preflight",
        status: "READY",
        actionRequired: "none",
        errorCode: null,
        nextStep: null,
        details: { gatesPassed: true },
      }),
    );

    const deploySpy = vi.fn(async () =>
      createEnvelope({
        ok: false,
        command: "deploy",
        store: "apple",
        stage: "upload",
        status: "FAILED",
        actionRequired: "agent",
        errorCode: "MISSING_CREDENTIALS",
        nextStep: "Set ASC_KEY_ID and ASC_ISSUER_ID.",
        details: { store: "apple" },
      }),
    );

    const statusSpy = vi.fn(async () =>
      createEnvelope({
        ok: true,
        command: "status",
        store: "firefox",
        stage: "status",
        status: "PENDING_REVIEW",
        actionRequired: "none",
        errorCode: null,
        nextStep: null,
        details: { version: "1.2.3" },
      }),
    );

    const server = createMcpServer({
      defaultCwd: "/workspace/demo",
      handlers: {
        runPreflight: preflightSpy,
        runDeploy: deploySpy,
        runStatus: statusSpy,
      },
    });

    const preflightResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "fastlane_preflight",
        arguments: { store: "play", dryRun: true },
      },
    });
    expect(preflightSpy).toHaveBeenCalledWith({
      cwd: "/workspace/demo",
      store: "play",
      dryRun: true,
    });
    expect(preflightResp).toMatchObject({
      jsonrpc: "2.0",
      id: 30,
      result: { isError: false, structuredContent: { ok: true, command: "preflight" } },
    });

    const deployResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "fastlane_deploy",
        arguments: {
          store: "apple",
          dryRun: false,
          publish: true,
          distribution: "testflight",
          versionName: "2.0.0",
          buildNumber: "42",
        },
      },
    });
    expect(deploySpy).toHaveBeenCalledWith({
      cwd: "/workspace/demo",
      store: "apple",
      dryRun: false,
      publish: true,
      distribution: "testflight",
      versionName: "2.0.0",
      buildNumber: "42",
    });
    expect(deployResp).toMatchObject({
      jsonrpc: "2.0",
      id: 31,
      result: {
        isError: true,
        structuredContent: {
          ok: false,
          command: "deploy",
          errorCode: "MISSING_CREDENTIALS",
        },
      },
    });

    const statusResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "fastlane_status",
        arguments: { store: "firefox" },
      },
    });
    expect(statusSpy).toHaveBeenCalledWith({
      cwd: "/workspace/demo",
      store: "firefox",
    });
    expect(statusResp).toMatchObject({
      jsonrpc: "2.0",
      id: 32,
      result: { isError: false, structuredContent: { ok: true, status: "PENDING_REVIEW" } },
    });
  });

  it("scrubs CWS_*, AMO_*, PLAY_*, ASC_* secrets from tool outputs and thrown errors", async () => {
    const leakyJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123";
    const leakyPem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----";

    const server = createMcpServer({
      handlers: {
        runStatus: async () => ({
          ok: true,
          command: "status",
          store: "all",
          stage: "status",
          status: "PUBLISHED",
          actionRequired: "none",
          errorCode: null,
          nextStep: `CWS_CLIENT_SECRET=super-secret-cws Bearer my-bearer-token ${leakyJwt}`,
          details: {
            token: "raw-token-value",
            privateKey: leakyPem,
            amoLine: "AMO_API_SECRET=amo-secret-123",
            playLine: "PLAY_SERVICE_ACCOUNT_JSON=sa-secret-456",
            ascLine: "ASC_PRIVATE_KEY_P8=asc-secret-789",
          },
        }),
        runDeploy: async () => {
          throw new Error(`Upstream failed with CWS_REFRESH_TOKEN=cws-ref-secret and ${leakyPem}`);
        },
      },
    });

    const statusResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "fastlane_status", arguments: {} },
    });
    const statusJson = JSON.stringify(statusResp);
    expect(statusJson).not.toContain("super-secret-cws");
    expect(statusJson).not.toContain("my-bearer-token");
    expect(statusJson).not.toContain("raw-token-value");
    expect(statusJson).not.toContain("amo-secret-123");
    expect(statusJson).not.toContain("sa-secret-456");
    expect(statusJson).not.toContain("asc-secret-789");
    expect(statusJson).not.toContain(leakyJwt);
    expect(statusJson).not.toContain("BEGIN PRIVATE KEY");
    expect(statusJson).toContain("[REDACTED]");

    const deployResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "fastlane_deploy", arguments: { store: "chrome" } },
    });
    const deployJson = JSON.stringify(deployResp);
    expect(deployJson).not.toContain("cws-ref-secret");
    expect(deployJson).not.toContain("BEGIN PRIVATE KEY");
    expect(deployJson).toContain("MCP_TOOL_EXECUTION_ERROR");
    expect(deployJson).toContain("[REDACTED]");
  });

  it("returns JSON-RPC error envelopes for parse errors, invalid requests, unknown methods, and invalid params", async () => {
    const server = createMcpServer();

    const parseErrRaw = await server.handleMessage("{not-valid-json");
    expect(parseErrRaw).not.toBeNull();
    expect(JSON.parse(parseErrRaw ?? "{}")).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: JSON_RPC_PARSE_ERROR },
    });

    const invalidReq = await server.handleRequest({ id: 99, method: "ping" });
    expect(invalidReq).toMatchObject({
      jsonrpc: "2.0",
      id: 99,
      error: { code: JSON_RPC_INVALID_REQUEST },
    });

    const unknownMethod = await server.handleRequest({
      jsonrpc: "2.0",
      id: 100,
      method: "resources/list",
    });
    expect(unknownMethod).toMatchObject({
      jsonrpc: "2.0",
      id: 100,
      error: { code: JSON_RPC_METHOD_NOT_FOUND },
    });

    // Reject unknown/credential arguments via strict Zod schema
    const strictReject = await server.handleRequest({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "fastlane_preflight",
        arguments: {
          store: "chrome",
          CWS_CLIENT_SECRET: "should-be-rejected",
        },
      },
    });
    expect(strictReject).toMatchObject({
      jsonrpc: "2.0",
      id: 101,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });

    const unknownTool = await server.handleRequest({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "fastlane_unknown",
        arguments: {},
      },
    });
    expect(unknownTool).toMatchObject({
      jsonrpc: "2.0",
      id: 102,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });
  });

  it("streams line-delimited JSON-RPC over stdio", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => {
      chunks.push(chunk.toString("utf8"));
    });

    const runPromise = startMcpStdioServer({ input, output });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.end();

    await runPromise;

    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result?: unknown });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(lines[1]?.id).toBe(2);
  });
});
