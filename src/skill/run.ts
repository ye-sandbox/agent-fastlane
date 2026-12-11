import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type CliEnvelope, createEnvelope } from "../envelope.js";

export type SkillAction = "path" | "show" | "install";

export interface SkillRunOptions {
  readonly action?: string;
  readonly targetDir?: string;
  readonly skillDir?: string;
  readonly homeDir?: string;
}

export function resolveDefaultSkillDir(): string {
  return fileURLToPath(new URL("../../skills/agent-fastlane", import.meta.url));
}

function discoverSkillInstallTargets(homeDir: string): string[] {
  const targets: string[] = [];
  const t3AntigravityRoot = join(homeDir, ".t3", "userdata", "providers", "antigravity");
  if (existsSync(t3AntigravityRoot)) {
    for (const entry of readdirSync(t3AntigravityRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const candidate = join(t3AntigravityRoot, entry.name, "skills");
        if (existsSync(candidate)) {
          targets.push(candidate);
        }
      }
    }
  }

  const agentsSkillsDir = join(homeDir, ".agents", "skills");
  if (targets.length === 0 || existsSync(agentsSkillsDir)) {
    targets.push(agentsSkillsDir);
  }

  return [...new Set(targets)];
}

function createSkillError(errorCode: string, message: string, nextStep: string): CliEnvelope {
  return createEnvelope({
    ok: false,
    command: "skill",
    store: "all",
    stage: "skill",
    status: "FAILED",
    actionRequired: "agent",
    errorCode,
    nextStep,
    details: { message },
  });
}

export function runSkill(options: SkillRunOptions = {}): CliEnvelope {
  const rawAction = (options.action ?? "path").trim().toLowerCase();
  if (rawAction !== "path" && rawAction !== "show" && rawAction !== "install") {
    return createSkillError(
      "INVALID_SKILL_ACTION",
      `Unsupported skill subcommand "${options.action ?? ""}". Expected path, show, or install.`,
      "Run `afl skill path`, `afl skill show`, or `afl skill install [--target <dir>]`.",
    );
  }

  const skillDir = resolve(options.skillDir ?? resolveDefaultSkillDir());
  const skillFilePath = join(skillDir, "SKILL.md");

  if (!existsSync(skillFilePath)) {
    return createSkillError(
      "SKILL_NOT_FOUND",
      `Packaged SKILL.md was not found at ${skillFilePath}.`,
      "Reinstall agent-fastlane or verify skills/agent-fastlane/SKILL.md exists.",
    );
  }

  if (rawAction === "path") {
    return createEnvelope({
      ok: true,
      command: "skill",
      store: "all",
      stage: "skill",
      status: "READY",
      actionRequired: "none",
      errorCode: null,
      nextStep: `Read ${skillFilePath} or run \`afl skill install\` to link it globally.`,
      details: {
        action: "path",
        skillDir,
        skillFilePath,
      },
    });
  }

  if (rawAction === "show") {
    const content = readFileSync(skillFilePath, "utf8");
    return createEnvelope({
      ok: true,
      command: "skill",
      store: "all",
      stage: "skill",
      status: "READY",
      actionRequired: "none",
      errorCode: null,
      nextStep: "Follow the workflow in details.content when operating agent-fastlane.",
      details: {
        action: "show",
        skillDir,
        skillFilePath,
        content,
      },
    });
  }

  const home = options.homeDir ?? homedir();
  const targetDirs =
    options.targetDir !== undefined
      ? [resolve(options.targetDir)]
      : discoverSkillInstallTargets(home);

  const installedLinks: string[] = [];
  for (const dir of targetDirs) {
    mkdirSync(dir, { recursive: true });
    const linkPath = join(dir, "agent-fastlane");
    try {
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink() || stat.isFile()) {
        unlinkSync(linkPath);
      } else {
        return createSkillError(
          "SKILL_TARGET_EXISTS",
          `Cannot overwrite non-symlink directory at ${linkPath}.`,
          `Remove ${linkPath} manually or pass --target <another-dir>.`,
        );
      }
    } catch {
      // Target does not exist yet.
    }
    symlinkSync(skillDir, linkPath);
    installedLinks.push(linkPath);
  }

  return createEnvelope({
    ok: true,
    command: "skill",
    store: "all",
    stage: "skill",
    status: "READY",
    actionRequired: "none",
    errorCode: null,
    nextStep: `Skill linked at ${installedLinks.join(", ")}. New agent threads will discover agent-fastlane automatically.`,
    details: {
      action: "install",
      skillDir,
      skillFilePath,
      installedLinks,
    },
  });
}
