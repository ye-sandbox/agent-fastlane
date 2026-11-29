import { spawn } from "node:child_process";
import type { QualityGates } from "../config/schema.js";
import { scrubString } from "../envelope.js";

export type QualityGateName = "typecheck" | "lint" | "test" | "build";

export const QUALITY_GATE_ORDER: readonly QualityGateName[] = [
  "typecheck",
  "lint",
  "test",
  "build",
];

const MAX_OUTPUT_TAIL_CHARS = 4_000;
const DEFAULT_GATE_TIMEOUT_MS = 300_000;

export interface CommandRunParams {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface CommandRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly errorMessage?: string;
}

export type CommandRunner = (params: CommandRunParams) => Promise<CommandRunResult>;

export interface QualityGateStepResult {
  readonly gate: QualityGateName;
  readonly command: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputTail: string;
}

export interface QualityGatesSummary {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly results: readonly QualityGateStepResult[];
  readonly failedGate: QualityGateStepResult | null;
}

function tailText(input: string, maxChars: number = MAX_OUTPUT_TAIL_CHARS): string {
  const scrubbed = scrubString(input.trim());
  if (scrubbed.length <= maxChars) {
    return scrubbed;
  }
  return `...${scrubbed.slice(scrubbed.length - maxChars)}`;
}

export function defaultCommandRunner(params: CommandRunParams): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    const child = spawn(params.command, {
      cwd: params.cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, params.timeoutMs);

    const finish = (result: CommandRunResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = tailText(stdout + chunk, MAX_OUTPUT_TAIL_CHARS * 2);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = tailText(stderr + chunk, MAX_OUTPUT_TAIL_CHARS * 2);
    });

    child.on("error", (error) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        errorMessage: error.message,
      });
    });

    child.on("close", (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

export interface RunQualityGatesOptions {
  readonly cwd: string;
  readonly qualityGates: QualityGates;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly commandRunner?: CommandRunner;
}

export async function runQualityGates(
  options: RunQualityGatesOptions,
): Promise<QualityGatesSummary> {
  const dryRun = options.dryRun ?? false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const runner = options.commandRunner ?? defaultCommandRunner;
  const results: QualityGateStepResult[] = [];

  for (const gate of QUALITY_GATE_ORDER) {
    const command = options.qualityGates[gate];
    if (command === undefined) {
      continue;
    }

    if (dryRun) {
      results.push({
        gate,
        command,
        status: "skipped",
        ok: true,
        exitCode: null,
        durationMs: 0,
        outputTail: "Skipped during --dry-run.",
      });
      continue;
    }

    const startedAt = Date.now();
    const runResult = await runner({
      command,
      cwd: options.cwd,
      timeoutMs,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    const combinedOutput = [runResult.stdout, runResult.stderr, runResult.errorMessage ?? ""]
      .filter((part) => part.trim().length > 0)
      .join("\n");
    const outputTail = tailText(combinedOutput);
    const passed = !runResult.timedOut && runResult.exitCode === 0;

    const stepResult: QualityGateStepResult = {
      gate,
      command,
      status: passed ? "passed" : "failed",
      ok: passed,
      exitCode: runResult.exitCode,
      durationMs,
      outputTail: runResult.timedOut
        ? tailText(`${outputTail}\nTimed out after ${timeoutMs}ms.`)
        : outputTail,
    };
    results.push(stepResult);

    if (!passed) {
      return {
        ok: false,
        dryRun,
        results,
        failedGate: stepResult,
      };
    }
  }

  return {
    ok: true,
    dryRun,
    results,
    failedGate: null,
  };
}
