import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { AgentFastlaneConfig } from "../config/schema.js";
import type { StoreScope } from "../envelope.js";
import { resolveTargetStores } from "./manifest.js";

export type MetadataStore = "play" | "apple";

export interface ParsedImageInfo {
  readonly format: "png" | "jpeg";
  readonly contentType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly sha256: string;
  readonly sha1: string;
  readonly md5: string;
}

export interface MetadataImageAsset {
  readonly filePath: string;
  readonly fileName: string;
  readonly imageType: string;
  readonly info: ParsedImageInfo;
}

export interface PlayLocaleMetadata {
  readonly locale: string;
  readonly title?: string;
  readonly shortDescription?: string;
  readonly fullDescription?: string;
  readonly video?: string;
  readonly images: Readonly<Record<string, readonly MetadataImageAsset[]>>;
}

export interface AppleLocaleMetadata {
  readonly locale: string;
  readonly name?: string;
  readonly subtitle?: string;
  readonly privacyPolicyUrl?: string;
  readonly description?: string;
  readonly keywords?: string;
  readonly promotionalText?: string;
  readonly whatsNew?: string;
  readonly supportUrl?: string;
  readonly marketingUrl?: string;
  readonly screenshots: Readonly<Record<string, readonly MetadataImageAsset[]>>;
}

export interface MetadataFinding {
  readonly severity: "error" | "warning";
  readonly store: MetadataStore;
  readonly locale: string;
  readonly field: string;
  readonly filePath: string;
  readonly code: string;
  readonly message: string;
}

export interface StoreMetadataAuditResult {
  readonly ok: boolean;
  readonly store: MetadataStore;
  readonly metadataDir: string;
  readonly localesCount: number;
  readonly imageCount: number;
  readonly findings: readonly MetadataFinding[];
}

export interface MetadataAuditSummary {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly errorCode: string | null;
  readonly nextStep: string | null;
  readonly stores: readonly StoreMetadataAuditResult[];
  readonly warnings: readonly string[];
  readonly playLocales: readonly PlayLocaleMetadata[];
  readonly appleLocales: readonly AppleLocaleMetadata[];
}

export const PLAY_METADATA_LIMITS = {
  title: 30,
  shortDescription: 80,
  fullDescription: 4_000,
  video: 512,
} as const;

export const APPLE_METADATA_LIMITS = {
  name: 30,
  subtitle: 30,
  keywords: 100,
  promotionalText: 170,
  description: 4_000,
  whatsNew: 4_000,
} as const;

export const APPLE_MAX_SCREENSHOTS_PER_SET = 10;

interface PlayImageRule {
  readonly maxCount: number;
  readonly minDimension?: number;
  readonly maxDimension?: number;
  readonly exactWidth?: number;
  readonly exactHeight?: number;
}

export const PLAY_IMAGE_RULES: Readonly<Record<string, PlayImageRule>> = {
  phoneScreenshots: { maxCount: 8, minDimension: 320, maxDimension: 3_840 },
  sevenInchScreenshots: { maxCount: 8, minDimension: 320, maxDimension: 3_840 },
  tenInchScreenshots: { maxCount: 8, minDimension: 320, maxDimension: 3_840 },
  tvScreenshots: { maxCount: 8, minDimension: 320, maxDimension: 3_840 },
  wearScreenshots: { maxCount: 8, minDimension: 320, maxDimension: 3_840 },
  featureGraphic: { maxCount: 1, exactWidth: 1_024, exactHeight: 500 },
  icon: { maxCount: 1, exactWidth: 512, exactHeight: 512 },
  tvBanner: { maxCount: 1, exactWidth: 1_280, exactHeight: 720 },
  promoGraphic: { maxCount: 1, exactWidth: 180, exactHeight: 120 },
};

export const APPLE_SCREENSHOT_DIMENSIONS: Readonly<
  Record<string, readonly (readonly [number, number])[]>
> = {
  APP_IPHONE_67: [
    [1290, 2796],
    [2796, 1290],
    [1260, 2736],
    [2736, 1260],
    [1320, 2868],
    [2868, 1320],
  ],
  APP_IPHONE_65: [
    [1242, 2688],
    [2688, 1242],
    [1284, 2778],
    [2778, 1284],
  ],
  APP_IPHONE_61: [
    [1179, 2556],
    [2556, 1179],
    [1170, 2532],
    [2532, 1170],
  ],
  APP_IPHONE_58: [
    [1125, 2436],
    [2436, 1125],
    [1170, 2532],
    [2532, 1170],
  ],
  APP_IPHONE_55: [
    [1242, 2208],
    [2208, 1242],
  ],
  APP_IPHONE_47: [
    [750, 1334],
    [1334, 750],
  ],
  APP_IPHONE_40: [
    [640, 1136],
    [1136, 640],
    [640, 1096],
    [1096, 640],
  ],
  APP_IPHONE_35: [
    [640, 960],
    [960, 640],
  ],
  APP_IPAD_PRO_3GEN_129: [
    [2048, 2732],
    [2732, 2048],
    [2064, 2752],
    [2752, 2064],
  ],
  APP_IPAD_PRO_3GEN_11: [
    [1668, 2388],
    [2388, 1668],
    [1640, 2360],
    [2360, 1640],
    [1668, 2420],
    [2420, 1668],
  ],
  APP_IPAD_PRO_129: [
    [2048, 2732],
    [2732, 2048],
  ],
  APP_IPAD_105: [
    [1668, 2224],
    [2224, 1668],
  ],
  APP_IPAD_97: [
    [1536, 2048],
    [2048, 1536],
  ],
  APP_DESKTOP: [
    [1280, 800],
    [1440, 900],
    [2560, 1600],
    [2880, 1800],
  ],
  APP_WATCH_ULTRA: [[410, 502]],
  APP_WATCH_SERIES_7: [[396, 484]],
  APP_WATCH_SERIES_4: [[368, 448]],
  APP_WATCH_SERIES_3: [[312, 390]],
  APP_APPLE_TV: [
    [1920, 1080],
    [3840, 2160],
  ],
  APP_APPLE_VISION_PRO: [[3840, 2160]],
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

function readUint16BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  if (b0 === undefined || b1 === undefined) {
    return 0;
  }
  return (b0 << 8) | b1;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) {
    return 0;
  }
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

export function parseImageMetadata(bytes: Uint8Array): ParsedImageInfo | null {
  if (bytes.byteLength < 16) {
    return null;
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sha1 = createHash("sha1").update(bytes).digest("hex");
  const md5 = createHash("md5").update(bytes).digest("hex");

  // PNG check
  let isPng = true;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      isPng = false;
      break;
    }
  }

  if (isPng) {
    if (bytes.byteLength < 24) {
      return null;
    }
    const chunkType = String.fromCharCode(
      bytes[12] ?? 0,
      bytes[13] ?? 0,
      bytes[14] ?? 0,
      bytes[15] ?? 0,
    );
    if (chunkType !== "IHDR") {
      return null;
    }
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    if (width <= 0 || height <= 0) {
      return null;
    }
    return {
      format: "png",
      contentType: "image/png",
      width,
      height,
      byteLength: bytes.byteLength,
      sha256,
      sha1,
      md5,
    };
  }

  // JPEG check (SOI = FF D8)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.byteLength) {
        break;
      }
      const marker = bytes[offset] ?? 0;
      offset += 1;

      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 1 >= bytes.byteLength) {
        break;
      }
      const segmentLength = readUint16BE(bytes, offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
        break;
      }
      if (isJpegSofMarker(marker)) {
        if (offset + 7 > bytes.byteLength) {
          return null;
        }
        const height = readUint16BE(bytes, offset + 3);
        const width = readUint16BE(bytes, offset + 5);
        if (width <= 0 || height <= 0) {
          return null;
        }
        return {
          format: "jpeg",
          contentType: "image/jpeg",
          width,
          height,
          byteLength: bytes.byteLength,
          sha256,
          sha1,
          md5,
        };
      }
      offset += segmentLength;
    }
  }

  return null;
}

function readOptionalTextFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }
  return readFileSync(filePath, "utf8").trim();
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function listSubdirectories(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  return readdirSync(dirPath)
    .filter((entry) => {
      const full = join(dirPath, entry);
      return statSync(full).isDirectory() && !entry.startsWith(".");
    })
    .sort();
}

function listImageFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  return readdirSync(dirPath)
    .filter((entry) => {
      const full = join(dirPath, entry);
      if (!statSync(full).isFile()) {
        return false;
      }
      return SUPPORTED_IMAGE_EXTENSIONS.has(extname(entry).toLowerCase());
    })
    .sort();
}

function validateCharLimit(params: {
  readonly store: MetadataStore;
  readonly locale: string;
  readonly field: string;
  readonly filePath: string;
  readonly value: string | undefined;
  readonly maxLength: number;
  readonly findings: MetadataFinding[];
}): void {
  if (params.value === undefined) {
    return;
  }
  const actual = [...params.value].length;
  if (actual > params.maxLength) {
    params.findings.push({
      severity: "error",
      store: params.store,
      locale: params.locale,
      field: params.field,
      filePath: params.filePath,
      code: "POLICY_VIOLATION",
      message: `${params.store} ${params.locale} ${params.field} exceeds max length (${String(actual)} > ${String(params.maxLength)} chars).`,
    });
  }
}

export function loadAndValidatePlayMetadata(params: {
  readonly cwd: string;
  readonly metadataDir: string;
}): {
  readonly audit: StoreMetadataAuditResult;
  readonly locales: readonly PlayLocaleMetadata[];
} {
  const resolvedDir = resolve(params.cwd, params.metadataDir);
  const findings: MetadataFinding[] = [];
  const locales: PlayLocaleMetadata[] = [];

  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    findings.push({
      severity: "error",
      store: "play",
      locale: "*",
      field: "metadataDir",
      filePath: resolvedDir,
      code: "METADATA_DIR_NOT_FOUND",
      message: `Google Play metadataDir does not exist: ${resolvedDir}`,
    });
    return {
      audit: {
        ok: false,
        store: "play",
        metadataDir: resolvedDir,
        localesCount: 0,
        imageCount: 0,
        findings,
      },
      locales,
    };
  }

  const localeDirs = listSubdirectories(resolvedDir);
  if (localeDirs.length === 0) {
    findings.push({
      severity: "error",
      store: "play",
      locale: "*",
      field: "metadataDir",
      filePath: resolvedDir,
      code: "METADATA_EMPTY",
      message: `No locale subdirectories found in Google Play metadataDir: ${resolvedDir}`,
    });
  }

  let totalImages = 0;

  for (const locale of localeDirs) {
    const localeDir = join(resolvedDir, locale);
    const titlePath = join(localeDir, "title.txt");
    const shortPath = join(localeDir, "short_description.txt");
    const fullPath = join(localeDir, "full_description.txt");
    const videoPath = join(localeDir, "video.txt");

    const title = readOptionalTextFile(titlePath);
    const shortDescription = readOptionalTextFile(shortPath);
    const fullDescription = readOptionalTextFile(fullPath);
    const video = readOptionalTextFile(videoPath);

    validateCharLimit({
      store: "play",
      locale,
      field: "title",
      filePath: titlePath,
      value: title,
      maxLength: PLAY_METADATA_LIMITS.title,
      findings,
    });
    validateCharLimit({
      store: "play",
      locale,
      field: "shortDescription",
      filePath: shortPath,
      value: shortDescription,
      maxLength: PLAY_METADATA_LIMITS.shortDescription,
      findings,
    });
    validateCharLimit({
      store: "play",
      locale,
      field: "fullDescription",
      filePath: fullPath,
      value: fullDescription,
      maxLength: PLAY_METADATA_LIMITS.fullDescription,
      findings,
    });

    if (video !== undefined && video.length > 0 && !isValidHttpUrl(video)) {
      findings.push({
        severity: "error",
        store: "play",
        locale,
        field: "video",
        filePath: videoPath,
        code: "POLICY_VIOLATION",
        message: `play ${locale} video URL must be http(s): ${video}`,
      });
    }

    const imagesRoot = join(localeDir, "images");
    const imageTypes = listSubdirectories(imagesRoot);
    const imagesByType: Record<string, MetadataImageAsset[]> = {};

    for (const imageType of imageTypes) {
      const rule = PLAY_IMAGE_RULES[imageType];
      const typeDir = join(imagesRoot, imageType);
      if (rule === undefined) {
        findings.push({
          severity: "error",
          store: "play",
          locale,
          field: `images.${imageType}`,
          filePath: typeDir,
          code: "INVALID_IMAGE_TYPE",
          message: `Unsupported Google Play image type "${imageType}". Supported types: ${Object.keys(PLAY_IMAGE_RULES).join(", ")}.`,
        });
        continue;
      }

      const files = listImageFiles(typeDir);
      if (files.length > rule.maxCount) {
        findings.push({
          severity: "error",
          store: "play",
          locale,
          field: `images.${imageType}`,
          filePath: typeDir,
          code: "POLICY_VIOLATION",
          message: `play ${locale} ${imageType} exceeds max image count (${String(files.length)} > ${String(rule.maxCount)}).`,
        });
      }

      const assets: MetadataImageAsset[] = [];
      for (const fileName of files) {
        const filePath = join(typeDir, fileName);
        const bytes = readFileSync(filePath);
        const info = parseImageMetadata(bytes);
        if (info === null) {
          findings.push({
            severity: "error",
            store: "play",
            locale,
            field: `images.${imageType}`,
            filePath,
            code: "INVALID_IMAGE_FORMAT",
            message: `Invalid or corrupt PNG/JPEG image: ${filePath}`,
          });
          continue;
        }

        if (
          rule.exactWidth !== undefined &&
          rule.exactHeight !== undefined &&
          (info.width !== rule.exactWidth || info.height !== rule.exactHeight)
        ) {
          findings.push({
            severity: "error",
            store: "play",
            locale,
            field: `images.${imageType}`,
            filePath,
            code: "POLICY_VIOLATION",
            message: `play ${locale} ${imageType} (${fileName}) must be ${String(rule.exactWidth)}x${String(rule.exactHeight)}, got ${String(info.width)}x${String(info.height)}.`,
          });
        }

        if (
          rule.minDimension !== undefined &&
          (info.width < rule.minDimension || info.height < rule.minDimension)
        ) {
          findings.push({
            severity: "error",
            store: "play",
            locale,
            field: `images.${imageType}`,
            filePath,
            code: "POLICY_VIOLATION",
            message: `play ${locale} ${imageType} (${fileName}) dimension ${String(info.width)}x${String(info.height)} is below minimum ${String(rule.minDimension)}px.`,
          });
        }

        if (
          rule.maxDimension !== undefined &&
          (info.width > rule.maxDimension || info.height > rule.maxDimension)
        ) {
          findings.push({
            severity: "error",
            store: "play",
            locale,
            field: `images.${imageType}`,
            filePath,
            code: "POLICY_VIOLATION",
            message: `play ${locale} ${imageType} (${fileName}) dimension ${String(info.width)}x${String(info.height)} exceeds maximum ${String(rule.maxDimension)}px.`,
          });
        }

        assets.push({
          filePath,
          fileName,
          imageType,
          info,
        });
        totalImages += 1;
      }

      if (assets.length > 0) {
        imagesByType[imageType] = assets;
      }
    }

    locales.push({
      locale,
      ...(title !== undefined ? { title } : {}),
      ...(shortDescription !== undefined ? { shortDescription } : {}),
      ...(fullDescription !== undefined ? { fullDescription } : {}),
      ...(video !== undefined ? { video } : {}),
      images: imagesByType,
    });
  }

  return {
    audit: {
      ok: findings.every((f) => f.severity !== "error"),
      store: "play",
      metadataDir: resolvedDir,
      localesCount: locales.length,
      imageCount: totalImages,
      findings,
    },
    locales,
  };
}

export function loadAndValidateAppleMetadata(params: {
  readonly cwd: string;
  readonly metadataDir: string;
}): {
  readonly audit: StoreMetadataAuditResult;
  readonly locales: readonly AppleLocaleMetadata[];
} {
  const resolvedDir = resolve(params.cwd, params.metadataDir);
  const findings: MetadataFinding[] = [];
  const locales: AppleLocaleMetadata[] = [];

  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    findings.push({
      severity: "error",
      store: "apple",
      locale: "*",
      field: "metadataDir",
      filePath: resolvedDir,
      code: "METADATA_DIR_NOT_FOUND",
      message: `Apple App Store metadataDir does not exist: ${resolvedDir}`,
    });
    return {
      audit: {
        ok: false,
        store: "apple",
        metadataDir: resolvedDir,
        localesCount: 0,
        imageCount: 0,
        findings,
      },
      locales,
    };
  }

  const localeDirs = listSubdirectories(resolvedDir);
  if (localeDirs.length === 0) {
    findings.push({
      severity: "error",
      store: "apple",
      locale: "*",
      field: "metadataDir",
      filePath: resolvedDir,
      code: "METADATA_EMPTY",
      message: `No locale subdirectories found in Apple metadataDir: ${resolvedDir}`,
    });
  }

  let totalImages = 0;

  for (const locale of localeDirs) {
    const localeDir = join(resolvedDir, locale);
    const namePath = join(localeDir, "name.txt");
    const subtitlePath = join(localeDir, "subtitle.txt");
    const descriptionPath = join(localeDir, "description.txt");
    const keywordsPath = join(localeDir, "keywords.txt");
    const promoPath = join(localeDir, "promotional_text.txt");
    const whatsNewPath = join(localeDir, "whats_new.txt");
    const supportUrlPath = join(localeDir, "support_url.txt");
    const marketingUrlPath = join(localeDir, "marketing_url.txt");
    const privacyUrlPath = join(localeDir, "privacy_url.txt");

    const name = readOptionalTextFile(namePath);
    const subtitle = readOptionalTextFile(subtitlePath);
    const description = readOptionalTextFile(descriptionPath);
    const keywords = readOptionalTextFile(keywordsPath);
    const promotionalText = readOptionalTextFile(promoPath);
    const whatsNew = readOptionalTextFile(whatsNewPath);
    const supportUrl = readOptionalTextFile(supportUrlPath);
    const marketingUrl = readOptionalTextFile(marketingUrlPath);
    const privacyPolicyUrl = readOptionalTextFile(privacyUrlPath);

    validateCharLimit({
      store: "apple",
      locale,
      field: "name",
      filePath: namePath,
      value: name,
      maxLength: APPLE_METADATA_LIMITS.name,
      findings,
    });
    validateCharLimit({
      store: "apple",
      locale,
      field: "subtitle",
      filePath: subtitlePath,
      value: subtitle,
      maxLength: APPLE_METADATA_LIMITS.subtitle,
      findings,
    });
    validateCharLimit({
      store: "apple",
      locale,
      field: "keywords",
      filePath: keywordsPath,
      value: keywords,
      maxLength: APPLE_METADATA_LIMITS.keywords,
      findings,
    });
    validateCharLimit({
      store: "apple",
      locale,
      field: "promotionalText",
      filePath: promoPath,
      value: promotionalText,
      maxLength: APPLE_METADATA_LIMITS.promotionalText,
      findings,
    });
    validateCharLimit({
      store: "apple",
      locale,
      field: "description",
      filePath: descriptionPath,
      value: description,
      maxLength: APPLE_METADATA_LIMITS.description,
      findings,
    });
    validateCharLimit({
      store: "apple",
      locale,
      field: "whatsNew",
      filePath: whatsNewPath,
      value: whatsNew,
      maxLength: APPLE_METADATA_LIMITS.whatsNew,
      findings,
    });

    for (const [field, filePath, value] of [
      ["supportUrl", supportUrlPath, supportUrl],
      ["marketingUrl", marketingUrlPath, marketingUrl],
      ["privacyPolicyUrl", privacyUrlPath, privacyPolicyUrl],
    ] as const) {
      if (value !== undefined && value.length > 0 && !isValidHttpUrl(value)) {
        findings.push({
          severity: "error",
          store: "apple",
          locale,
          field,
          filePath,
          code: "POLICY_VIOLATION",
          message: `apple ${locale} ${field} must be a valid http(s) URL: ${value}`,
        });
      }
    }

    const screenshotsRoot = join(localeDir, "screenshots");
    const displayTypes = listSubdirectories(screenshotsRoot);
    const screenshotsByType: Record<string, MetadataImageAsset[]> = {};

    for (const displayType of displayTypes) {
      const allowedDims = APPLE_SCREENSHOT_DIMENSIONS[displayType];
      const typeDir = join(screenshotsRoot, displayType);
      if (allowedDims === undefined) {
        findings.push({
          severity: "error",
          store: "apple",
          locale,
          field: `screenshots.${displayType}`,
          filePath: typeDir,
          code: "INVALID_SCREENSHOT_DISPLAY_TYPE",
          message: `Unsupported Apple screenshot displayType "${displayType}".`,
        });
        continue;
      }

      const files = listImageFiles(typeDir);
      if (files.length > APPLE_MAX_SCREENSHOTS_PER_SET) {
        findings.push({
          severity: "error",
          store: "apple",
          locale,
          field: `screenshots.${displayType}`,
          filePath: typeDir,
          code: "POLICY_VIOLATION",
          message: `apple ${locale} ${displayType} exceeds max screenshot count (${String(files.length)} > ${String(APPLE_MAX_SCREENSHOTS_PER_SET)}).`,
        });
      }

      const assets: MetadataImageAsset[] = [];
      for (const fileName of files) {
        const filePath = join(typeDir, fileName);
        const bytes = readFileSync(filePath);
        const info = parseImageMetadata(bytes);
        if (info === null) {
          findings.push({
            severity: "error",
            store: "apple",
            locale,
            field: `screenshots.${displayType}`,
            filePath,
            code: "INVALID_IMAGE_FORMAT",
            message: `Invalid or corrupt PNG/JPEG screenshot: ${filePath}`,
          });
          continue;
        }

        const matchesDims = allowedDims.some(([w, h]) => info.width === w && info.height === h);
        if (!matchesDims) {
          const expected = allowedDims.map(([w, h]) => `${String(w)}x${String(h)}`).join(", ");
          findings.push({
            severity: "error",
            store: "apple",
            locale,
            field: `screenshots.${displayType}`,
            filePath,
            code: "POLICY_VIOLATION",
            message: `apple ${locale} ${displayType} (${fileName}) has invalid dimensions ${String(info.width)}x${String(info.height)}; expected one of: ${expected}.`,
          });
        }

        assets.push({
          filePath,
          fileName,
          imageType: displayType,
          info,
        });
        totalImages += 1;
      }

      if (assets.length > 0) {
        screenshotsByType[displayType] = assets;
      }
    }

    locales.push({
      locale,
      ...(name !== undefined ? { name } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(privacyPolicyUrl !== undefined ? { privacyPolicyUrl } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      ...(promotionalText !== undefined ? { promotionalText } : {}),
      ...(whatsNew !== undefined ? { whatsNew } : {}),
      ...(supportUrl !== undefined ? { supportUrl } : {}),
      ...(marketingUrl !== undefined ? { marketingUrl } : {}),
      screenshots: screenshotsByType,
    });
  }

  return {
    audit: {
      ok: findings.every((f) => f.severity !== "error"),
      store: "apple",
      metadataDir: resolvedDir,
      localesCount: locales.length,
      imageCount: totalImages,
      findings,
    },
    locales,
  };
}

export function auditMetadata(params: {
  readonly cwd: string;
  readonly config: AgentFastlaneConfig;
  readonly scope: StoreScope;
}): MetadataAuditSummary {
  const targetStores = resolveTargetStores(params.config, params.scope);
  const storeResults: StoreMetadataAuditResult[] = [];
  const playLocales: PlayLocaleMetadata[] = [];
  const appleLocales: AppleLocaleMetadata[] = [];

  if (targetStores.includes("play") && params.config.stores.play?.metadataDir !== undefined) {
    const playResult = loadAndValidatePlayMetadata({
      cwd: params.cwd,
      metadataDir: params.config.stores.play.metadataDir,
    });
    storeResults.push(playResult.audit);
    playLocales.push(...playResult.locales);
  }

  if (targetStores.includes("apple") && params.config.stores.apple?.metadataDir !== undefined) {
    const appleResult = loadAndValidateAppleMetadata({
      cwd: params.cwd,
      metadataDir: params.config.stores.apple.metadataDir,
    });
    storeResults.push(appleResult.audit);
    appleLocales.push(...appleResult.locales);
  }

  if (storeResults.length === 0) {
    return {
      ok: true,
      checked: false,
      errorCode: null,
      nextStep: null,
      stores: [],
      warnings: [],
      playLocales: [],
      appleLocales: [],
    };
  }

  const allErrors = storeResults.flatMap((s) => s.findings.filter((f) => f.severity === "error"));
  const warnings = storeResults.flatMap((s) =>
    s.findings.filter((f) => f.severity === "warning").map((f) => f.message),
  );

  const firstError = allErrors[0];
  return {
    ok: allErrors.length === 0,
    checked: true,
    errorCode: firstError !== undefined ? firstError.code : null,
    nextStep:
      firstError !== undefined
        ? `Fix metadata validation error (${firstError.message}) and re-run preflight.`
        : null,
    stores: storeResults,
    warnings,
    playLocales,
    appleLocales,
  };
}
