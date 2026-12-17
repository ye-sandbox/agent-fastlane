import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { scrubString } from "../envelope.js";
import type { FetchLike } from "../http/client.js";
import { readPackageVersion } from "../version.js";
import {
  type JsonRpcId,
  JsonRpcIdSchema,
  JsonRpcRequestSchema,
  McpToolCallParamsSchema,
} from "./schemas.js";
import {
  DEFAULT_MCP_HANDLERS,
  invokeMcpTool,
  MCP_TOOL_DEFINITIONS,
  type McpCoreHandlers,
  McpInvalidParamsError,
  type McpToolExecutionContext,
} from "./tools.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpServerOptions {
  readonly defaultCwd?: string;
  readonly handlers?: Partial<McpCoreHandlers>;
  readonly fetchImpl?: FetchLike;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly serverName?: string;
  readonly serverVersion?: string;
}

export interface McpStdioServerOptions extends McpServerOptions {
  readonly input?: Readable;
  readonly output?: Writable;
}

export interface McpServer {
  readonly handleMessage: (rawLine: string) => Promise<string | null>;
  readonly handleRequest: (payload: unknown) => Promise<JsonRpcResponse | null>;
}

function makeErrorResponse(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message: scrubString(message),
    },
  };
}

function extractSafeId(payload: unknown): JsonRpcId {
  if (typeof payload !== "object" || payload === null || !("id" in payload)) {
    return null;
  }
  const parsed = JsonRpcIdSchema.safeParse((payload as { id?: unknown }).id);
  return parsed.success ? parsed.data : null;
}

function negotiateProtocolVersion(params: unknown): string {
  if (typeof params === "object" && params !== null && "protocolVersion" in params) {
    const requested = (params as { protocolVersion?: unknown }).protocolVersion;
    if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)) {
      return requested;
    }
  }
  return MCP_PROTOCOL_VERSION;
}

export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const serverName = options.serverName ?? "agent-fastlane";
  const serverVersion = options.serverVersion ?? readPackageVersion();
  const context: McpToolExecutionContext = {
    defaultCwd: options.defaultCwd ?? process.cwd(),
    handlers: {
      ...DEFAULT_MCP_HANDLERS,
      ...options.handlers,
    },
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };

  async function handleRequest(payload: unknown): Promise<JsonRpcResponse | null> {
    const parsedRequest = JsonRpcRequestSchema.safeParse(payload);
    if (!parsedRequest.success) {
      return makeErrorResponse(
        extractSafeId(payload),
        JSON_RPC_INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 request.",
      );
    }

    const request = parsedRequest.data;

    // JSON-RPC notifications have no id and must not receive a response.
    if (request.id === undefined) {
      return null;
    }

    const id = request.id;

    try {
      switch (request.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: negotiateProtocolVersion(request.params),
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: serverName,
                version: serverVersion,
              },
            },
          };

        case "ping":
          return {
            jsonrpc: "2.0",
            id,
            result: {},
          };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: MCP_TOOL_DEFINITIONS,
            },
          };

        case "tools/call": {
          const parsedParams = McpToolCallParamsSchema.safeParse(request.params);
          if (!parsedParams.success) {
            return makeErrorResponse(
              id,
              JSON_RPC_INVALID_PARAMS,
              "Invalid tools/call params: expected { name: string, arguments?: object }.",
            );
          }

          const result = await invokeMcpTool(
            parsedParams.data.name,
            parsedParams.data.arguments,
            context,
          );
          return {
            jsonrpc: "2.0",
            id,
            result,
          };
        }

        default:
          return makeErrorResponse(
            id,
            JSON_RPC_METHOD_NOT_FOUND,
            `Method not found: ${request.method}`,
          );
      }
    } catch (error) {
      if (error instanceof McpInvalidParamsError) {
        return makeErrorResponse(id, JSON_RPC_INVALID_PARAMS, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      return makeErrorResponse(id, JSON_RPC_INTERNAL_ERROR, message);
    }
  }

  async function handleMessage(rawLine: string): Promise<string | null> {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Malformed JSON";
      return JSON.stringify(
        makeErrorResponse(null, JSON_RPC_PARSE_ERROR, `Parse error: ${detail}`),
      );
    }

    const response = await handleRequest(parsed);
    return response === null ? null : JSON.stringify(response);
  }

  return {
    handleMessage,
    handleRequest,
  };
}

export async function startMcpStdioServer(options: McpStdioServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = createMcpServer(options);

  const rl = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  for await (const line of rl) {
    const responseLine = await server.handleMessage(line);
    if (responseLine !== null) {
      output.write(`${responseLine}\n`);
    }
  }
}
