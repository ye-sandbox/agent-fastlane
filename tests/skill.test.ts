import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSkill } from "../src/skill/run.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runSkill", () => {
  it("returns the bundled SKILL.md path by default", () => {
    const result = runSkill();
    expect(result.ok).toBe(true);
    expect(result.command).toBe("skill");
    expect(result.stage).toBe("skill");
    expect(result.details.action).toBe("path");
    expect(typeof result.details.skillFilePath).toBe("string");
    expect(String(result.details.skillFilePath)).toMatch(/skills\/agent-fastlane\/SKILL\.md$/);
  });

  it("returns SKILL.md contents for show", () => {
    const result = runSkill({ action: "show" });
    expect(result.ok).toBe(true);
    expect(result.details.action).toBe("show");
    expect(String(result.details.content)).toContain("agent-fastlane");
  });

  it("symlinks the skill directory into discovered or targeted directories", () => {
    const homeDir = makeTempDir("afl-skill-home-");
    const t3Skills = join(homeDir, ".t3", "userdata", "providers", "antigravity", "abc", "skills");
    mkdirSync(t3Skills, { recursive: true });

    const result = runSkill({ action: "install", homeDir });
    expect(result.ok).toBe(true);
    expect(result.details.installedLinks).toEqual([join(t3Skills, "agent-fastlane")]);

    const linkStat = lstatSync(join(t3Skills, "agent-fastlane"));
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(t3Skills, "agent-fastlane"))).toBe(result.details.skillDir);
  });

  it("fails safely if target path is a real directory", () => {
    const targetDir = makeTempDir("afl-skill-target-");
    mkdirSync(join(targetDir, "agent-fastlane"));
    writeFileSync(join(targetDir, "agent-fastlane", "keep.txt"), "keep", "utf8");

    const result = runSkill({ action: "install", targetDir });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("SKILL_TARGET_EXISTS");
  });

  it("rejects unknown skill subcommands", () => {
    const result = runSkill({ action: "unknown" });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("INVALID_SKILL_ACTION");
  });
});
