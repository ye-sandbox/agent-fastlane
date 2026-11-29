import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FirefoxStoreConfig } from "../config/schema.js";
import { scrubString } from "../envelope.js";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const MIN_EOCD_SIZE = 22;
const MAX_ZIP_COMMENT_BYTES = 65_535;

export interface ZipEntryInfo {
  readonly path: string;
  readonly uncompressedSize: number;
}

export interface SourceArchiveViolation {
  readonly path: string;
  readonly rule: "node_modules" | "env_file" | "secret_key" | "git_dir" | "build_artifact";
  readonly message: string;
}

export interface SourceArchiveAuditResult {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly archivePath: string | null;
  readonly entryCount: number;
  readonly errorCode:
    | "SOURCE_ARCHIVE_MISSING"
    | "SOURCE_ARCHIVE_INVALID"
    | "SOURCE_ARCHIVE_HYGIENE_ERROR"
    | null;
  readonly nextStep: string | null;
  readonly violations: readonly SourceArchiveViolation[];
}

const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const BUILD_ARTIFACT_DIRS = new Set([".output", "dist", "build", "web-ext-artifacts"]);
const SECRET_KEY_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];
const SECRET_EXACT_NAMES = new Set(["id_rsa", "id_ed25519", "id_ecdsa", ".npmrc", ".netrc"]);

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - MIN_EOCD_SIZE - MAX_ZIP_COMMENT_BYTES);
  for (let offset = buffer.length - MIN_EOCD_SIZE; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + MIN_EOCD_SIZE + commentLen === buffer.length) {
        return offset;
      }
    }
  }
  return -1;
}

export function listZipEntries(buffer: Buffer): ZipEntryInfo[] {
  if (buffer.length < MIN_EOCD_SIZE) {
    throw new Error("File is too small to be a valid ZIP archive.");
  }

  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error("Missing ZIP End of Central Directory record.");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset === 0xffffffff || totalEntries === 0xffff) {
    throw new Error("ZIP64 archives are not supported for source archive inspection.");
  }

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error("Corrupted ZIP central directory bounds.");
  }

  const entries: ZipEntryInfo[] = [];
  let cursor = centralDirOffset;
  const end = centralDirOffset + centralDirSize;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > end) {
      throw new Error("Truncated ZIP central directory header.");
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid ZIP central directory entry signature.");
    }

    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraFieldLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLength;
    if (nameEnd + extraFieldLength + commentLength > end) {
      throw new Error("Corrupted ZIP entry lengths.");
    }

    const rawName = buffer.subarray(nameStart, nameEnd).toString("utf8");
    const normalizedPath = rawName.replaceAll("\\", "/");
    entries.push({
      path: normalizedPath,
      uncompressedSize,
    });

    cursor = nameEnd + extraFieldLength + commentLength;
  }

  return entries;
}

export function classifyZipEntryViolation(entryPath: string): SourceArchiveViolation | null {
  const trimmed = entryPath.replace(/^\.\//, "").replace(/\/+$/, "");
  if (trimmed.length === 0) {
    return null;
  }

  const segments = trimmed.split("/").filter((s) => s.length > 0);
  const lowerSegments = segments.map((s) => s.toLowerCase());
  const basename = lowerSegments[lowerSegments.length - 1] ?? "";

  if (lowerSegments.includes("node_modules")) {
    return {
      path: entryPath,
      rule: "node_modules",
      message: `Prohibited \`node_modules\` entry found in source archive: "${entryPath}".`,
    };
  }

  if (lowerSegments.includes(".git")) {
    return {
      path: entryPath,
      rule: "git_dir",
      message: `Prohibited \`.git\` metadata entry found in source archive: "${entryPath}".`,
    };
  }

  if (
    (basename === ".env" || basename.startsWith(".env.")) &&
    !ALLOWED_ENV_BASENAMES.has(basename)
  ) {
    return {
      path: entryPath,
      rule: "env_file",
      message: `Prohibited environment secret file found in source archive: "${entryPath}".`,
    };
  }

  if (
    SECRET_EXACT_NAMES.has(basename) ||
    SECRET_KEY_EXTENSIONS.some((ext) => basename.endsWith(ext)) ||
    /^service[-_]?account.*\.json$/i.test(basename)
  ) {
    return {
      path: entryPath,
      rule: "secret_key",
      message: `Prohibited credential/key file found in source archive: "${entryPath}".`,
    };
  }

  const topSegment = lowerSegments[0];
  if (topSegment !== undefined && BUILD_ARTIFACT_DIRS.has(topSegment)) {
    return {
      path: entryPath,
      rule: "build_artifact",
      message: `Build output directory "${topSegment}/" must not be bundled inside source-code.zip ("${entryPath}").`,
    };
  }

  return null;
}

export function auditFirefoxSourceArchive(params: {
  readonly cwd: string;
  readonly firefoxConfig: FirefoxStoreConfig;
}): SourceArchiveAuditResult {
  const { cwd, firefoxConfig } = params;
  if (!firefoxConfig.requiresSourceArchive) {
    return {
      ok: true,
      checked: false,
      archivePath: null,
      entryCount: 0,
      errorCode: null,
      nextStep: null,
      violations: [],
    };
  }

  if (firefoxConfig.sourceArchivePath === undefined) {
    return {
      ok: false,
      checked: true,
      archivePath: null,
      entryCount: 0,
      errorCode: "SOURCE_ARCHIVE_MISSING",
      nextStep:
        "Set `stores.firefox.sourceArchivePath` in agent-fastlane.config.json and generate it with `git archive --format=zip -o <path> HEAD`.",
      violations: [],
    };
  }

  const archivePath = resolve(cwd, firefoxConfig.sourceArchivePath);
  if (!existsSync(archivePath)) {
    return {
      ok: false,
      checked: true,
      archivePath,
      entryCount: 0,
      errorCode: "SOURCE_ARCHIVE_MISSING",
      nextStep: `Firefox source archive not found at "${archivePath}". Create a clean archive via \`git archive --format=zip -o ${firefoxConfig.sourceArchivePath} HEAD\`.`,
      violations: [],
    };
  }

  let entries: ZipEntryInfo[];
  try {
    const buffer = readFileSync(archivePath);
    entries = listZipEntries(buffer);
  } catch (error) {
    const reason = error instanceof Error ? scrubString(error.message) : "Malformed ZIP file.";
    return {
      ok: false,
      checked: true,
      archivePath,
      entryCount: 0,
      errorCode: "SOURCE_ARCHIVE_INVALID",
      nextStep: `Source archive "${archivePath}" could not be parsed (${reason}). Rebuild it via \`git archive --format=zip -o ${firefoxConfig.sourceArchivePath} HEAD\`.`,
      violations: [],
    };
  }

  if (entries.length === 0) {
    return {
      ok: false,
      checked: true,
      archivePath,
      entryCount: 0,
      errorCode: "SOURCE_ARCHIVE_INVALID",
      nextStep: `Source archive "${archivePath}" is empty. Rebuild it via \`git archive --format=zip -o ${firefoxConfig.sourceArchivePath} HEAD\`.`,
      violations: [],
    };
  }

  const violations: SourceArchiveViolation[] = [];
  for (const entry of entries) {
    const violation = classifyZipEntryViolation(entry.path);
    if (violation !== null) {
      violations.push(violation);
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      checked: true,
      archivePath,
      entryCount: entries.length,
      errorCode: "SOURCE_ARCHIVE_HYGIENE_ERROR",
      nextStep: `Remove prohibited files (${violations.length} violation${violations.length === 1 ? "" : "s"}) from "${archivePath}". Recreate cleanly using \`git archive --format=zip -o ${firefoxConfig.sourceArchivePath} HEAD\`.`,
      violations,
    };
  }

  return {
    ok: true,
    checked: true,
    archivePath,
    entryCount: entries.length,
    errorCode: null,
    nextStep: null,
    violations: [],
  };
}
