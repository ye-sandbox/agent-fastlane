import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadAndValidateAppleMetadata,
  loadAndValidatePlayMetadata,
  parseImageMetadata,
} from "../src/preflight/metadata.js";

function createMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // color type RGBA
  return buf;
}

function createMinimalJpeg(width: number, height: number): Buffer {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // segment length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // components
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

describe("parseImageMetadata", () => {
  it("parses PNG IHDR dimensions and hashes", () => {
    const png = createMinimalPng(1290, 2796);
    const parsed = parseImageMetadata(png);
    expect(parsed).not.toBeNull();
    expect(parsed?.format).toBe("png");
    expect(parsed?.contentType).toBe("image/png");
    expect(parsed?.width).toBe(1290);
    expect(parsed?.height).toBe(2796);
    expect(parsed?.md5).toHaveLength(32);
    expect(parsed?.sha256).toHaveLength(64);
  });

  it("parses JPEG SOF0 dimensions", () => {
    const jpg = createMinimalJpeg(1024, 500);
    const parsed = parseImageMetadata(jpg);
    expect(parsed).not.toBeNull();
    expect(parsed?.format).toBe("jpeg");
    expect(parsed?.contentType).toBe("image/jpeg");
    expect(parsed?.width).toBe(1024);
    expect(parsed?.height).toBe(500);
  });

  it("returns null for corrupt or non-image bytes", () => {
    expect(parseImageMetadata(Buffer.from("not-an-image"))).toBeNull();
  });
});

describe("metadata preflight validation", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "afl-meta-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads and validates valid Google Play per-locale metadata and images", () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/play/en-US");
    mkdirSync(join(localeDir, "images/phoneScreenshots"), { recursive: true });
    mkdirSync(join(localeDir, "images/featureGraphic"), { recursive: true });

    writeFileSync(join(localeDir, "title.txt"), "My App");
    writeFileSync(join(localeDir, "short_description.txt"), "Fast and reliable app.");
    writeFileSync(join(localeDir, "full_description.txt"), "Full description text.");
    writeFileSync(join(localeDir, "images/phoneScreenshots/01.png"), createMinimalPng(1080, 1920));
    writeFileSync(
      join(localeDir, "images/featureGraphic/banner.jpg"),
      createMinimalJpeg(1024, 500),
    );

    const result = loadAndValidatePlayMetadata({
      cwd: root,
      metadataDir: "metadata/play",
    });

    expect(result.audit.ok).toBe(true);
    expect(result.audit.localesCount).toBe(1);
    expect(result.audit.imageCount).toBe(2);
    expect(result.locales[0]?.title).toBe("My App");
    expect(result.locales[0]?.images.phoneScreenshots).toHaveLength(1);
  });

  it("fails Google Play validation when character limits or dimensions are violated", () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/play/en-US");
    mkdirSync(join(localeDir, "images/featureGraphic"), { recursive: true });

    writeFileSync(join(localeDir, "short_description.txt"), "a".repeat(81));
    writeFileSync(join(localeDir, "full_description.txt"), "b".repeat(4001));
    writeFileSync(join(localeDir, "images/featureGraphic/bad.png"), createMinimalPng(800, 400));

    const result = loadAndValidatePlayMetadata({
      cwd: root,
      metadataDir: "metadata/play",
    });

    expect(result.audit.ok).toBe(false);
    expect(result.audit.findings.map((f) => f.field)).toEqual([
      "shortDescription",
      "fullDescription",
      "images.featureGraphic",
    ]);
  });

  it("loads and validates valid Apple ASC per-locale metadata and screenshots", () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/apple/en-US");
    mkdirSync(join(localeDir, "screenshots/APP_IPHONE_67"), { recursive: true });

    writeFileSync(join(localeDir, "name.txt"), "My App");
    writeFileSync(join(localeDir, "subtitle.txt"), "Great Subtitle");
    writeFileSync(join(localeDir, "keywords.txt"), "productivity,tools,fast");
    writeFileSync(join(localeDir, "description.txt"), "App Store description.");
    writeFileSync(join(localeDir, "support_url.txt"), "https://example.com/support");
    writeFileSync(
      join(localeDir, "screenshots/APP_IPHONE_67/01.png"),
      createMinimalPng(1290, 2796),
    );

    const result = loadAndValidateAppleMetadata({
      cwd: root,
      metadataDir: "metadata/apple",
    });

    expect(result.audit.ok).toBe(true);
    expect(result.audit.localesCount).toBe(1);
    expect(result.audit.imageCount).toBe(1);
    expect(result.locales[0]?.keywords).toBe("productivity,tools,fast");
  });

  it("fails Apple validation on keywords > 100, subtitle > 30, and wrong screenshot dimensions", () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/apple/en-US");
    mkdirSync(join(localeDir, "screenshots/APP_IPHONE_67"), { recursive: true });

    writeFileSync(join(localeDir, "subtitle.txt"), "s".repeat(31));
    writeFileSync(join(localeDir, "keywords.txt"), "k".repeat(101));
    writeFileSync(join(localeDir, "screenshots/APP_IPHONE_67/01.png"), createMinimalPng(100, 100));

    const result = loadAndValidateAppleMetadata({
      cwd: root,
      metadataDir: "metadata/apple",
    });

    expect(result.audit.ok).toBe(false);
    expect(result.audit.findings.map((f) => f.field)).toEqual([
      "subtitle",
      "keywords",
      "screenshots.APP_IPHONE_67",
    ]);
  });
});
