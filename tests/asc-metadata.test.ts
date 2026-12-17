import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AscAuthCredentials, createAscV1Client } from "../src/adapters/index.js";
import { runDeploy } from "../src/deploy/index.js";
import { loadAndValidateAppleMetadata } from "../src/preflight/metadata.js";
import { getMockAgent } from "./setup.js";

function createMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function buildMinimalIpaZip(): Buffer {
  const entries = [
    { name: "Payload/MyApp.app/Info.plist", content: "<plist/>" },
    { name: "Payload/MyApp.app/MyApp", content: "bin" },
  ];
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.content, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralChunks.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function createAscTestCredentials(): AscAuthCredentials {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    ok: true,
    issuerId: "11111111-2222-3333-4444-555555555555",
    keyId: "ABC123DEF4",
    privateKey: pem,
    appId: "999888777",
    bundleId: "com.example.ios",
  };
}

describe("Apple ASC v1 metadata & screenshots sync", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "afl-asc-meta-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports dryRun diffing without making outbound HTTP calls", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/apple/en-US");
    mkdirSync(join(localeDir, "screenshots/APP_IPHONE_67"), { recursive: true });
    writeFileSync(join(localeDir, "name.txt"), "My iOS App");
    writeFileSync(join(localeDir, "subtitle.txt"), "Fast & Clean");
    writeFileSync(join(localeDir, "keywords.txt"), "ios,fast,clean");
    writeFileSync(
      join(localeDir, "screenshots/APP_IPHONE_67/01.png"),
      createMinimalPng(1290, 2796),
    );

    const { locales } = loadAndValidateAppleMetadata({
      cwd: root,
      metadataDir: "metadata/apple",
    });

    const client = createAscV1Client({ credentials: createAscTestCredentials() });
    const res = await client.syncMetadata({ locales, dryRun: true });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.status).toBe("DRY_RUN_OK");
    expect(res.localesUpdated).toBe(1);
    expect(res.screenshotsUploaded).toBe(1);
    expect(res.diffs[0]?.appInfoAction).toBe("planned");
    expect(res.diffs[0]?.versionAction).toBe("planned");
  });

  it("syncs appInfoLocalizations, appStoreVersionLocalizations, and chunked appScreenshots", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/apple/en-US");
    mkdirSync(join(localeDir, "screenshots/APP_IPHONE_67"), { recursive: true });
    writeFileSync(join(localeDir, "name.txt"), "My iOS App");
    writeFileSync(join(localeDir, "subtitle.txt"), "New Subtitle");
    writeFileSync(join(localeDir, "keywords.txt"), "ios,fast,clean");
    writeFileSync(join(localeDir, "description.txt"), "Updated description.");
    const pngBytes = createMinimalPng(1290, 2796);
    writeFileSync(join(localeDir, "screenshots/APP_IPHONE_67/01.png"), pngBytes);

    const { locales } = loadAndValidateAppleMetadata({
      cwd: root,
      metadataDir: "metadata/apple",
    });

    const mockAgent = getMockAgent();
    const ascPool = mockAgent.get("https://api.appstoreconnect.apple.com");
    const uploadPool = mockAgent.get("https://upload.example.apple.com");

    ascPool
      .intercept({ path: "/v1/apps/999888777/appInfos?limit=20", method: "GET" })
      .reply(
        200,
        { data: [{ id: "app-info-1", attributes: {} }] },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({
        path: "/v1/apps/999888777/appStoreVersions?filter[platform]=IOS&limit=20",
        method: "GET",
      })
      .reply(
        200,
        {
          data: [
            {
              id: "ver-1",
              attributes: {
                platform: "IOS",
                versionString: "1.2.0",
                appStoreState: "PREPARE_FOR_SUBMISSION",
              },
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({ path: "/v1/appInfos/app-info-1/appInfoLocalizations?limit=50", method: "GET" })
      .reply(
        200,
        {
          data: [
            {
              id: "info-loc-1",
              attributes: { locale: "en-US", name: "My iOS App", subtitle: "Old Subtitle" },
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({
        path: "/v1/appStoreVersions/ver-1/appStoreVersionLocalizations?limit=50",
        method: "GET",
      })
      .reply(
        200,
        {
          data: [
            {
              id: "ver-loc-1",
              attributes: { locale: "en-US", keywords: "old", description: "Old desc" },
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({ path: "/v1/appInfoLocalizations/info-loc-1", method: "PATCH" })
      .reply(
        200,
        { data: { id: "info-loc-1" } },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({ path: "/v1/appStoreVersionLocalizations/ver-loc-1", method: "PATCH" })
      .reply(
        200,
        { data: { id: "ver-loc-1" } },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({
        path: "/v1/appStoreVersionLocalizations/ver-loc-1/appScreenshotSets?limit=50",
        method: "GET",
      })
      .reply(
        200,
        {
          data: [
            {
              id: "set-67",
              attributes: { screenshotDisplayType: "APP_IPHONE_67" },
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({ path: "/v1/appScreenshotSets/set-67/appScreenshots?limit=50", method: "GET" })
      .reply(
        200,
        {
          data: [
            {
              id: "old-shot-1",
              attributes: { sourceFileChecksum: "00000000000000000000000000000000" },
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      );

    ascPool.intercept({ path: "/v1/appScreenshots/old-shot-1", method: "DELETE" }).reply(204, "");

    ascPool.intercept({ path: "/v1/appScreenshots", method: "POST" }).reply(
      201,
      {
        data: {
          id: "new-shot-1",
          attributes: {
            fileName: "01.png",
            fileSize: pngBytes.byteLength,
            uploadOperations: [
              {
                method: "PUT",
                url: "https://upload.example.apple.com/chunk-1",
                offset: 0,
                length: pngBytes.byteLength,
                requestHeaders: [{ name: "Content-Type", value: "image/png" }],
              },
            ],
          },
        },
      },
      { headers: { "content-type": "application/json" } },
    );

    uploadPool.intercept({ path: "/chunk-1", method: "PUT" }).reply(200, "");

    ascPool
      .intercept({ path: "/v1/appScreenshots/new-shot-1", method: "PATCH" })
      .reply(
        200,
        { data: { id: "new-shot-1" } },
        { headers: { "content-type": "application/json" } },
      );

    ascPool
      .intercept({
        path: "/v1/appScreenshotSets/set-67/relationships/appScreenshots",
        method: "PATCH",
      })
      .reply(204, "");

    const client = createAscV1Client({ credentials: createAscTestCredentials() });
    const res = await client.syncMetadata({
      locales,
      platform: "IOS",
      versionString: "1.2.0",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("METADATA_SYNCED");
    expect(res.localesUpdated).toBe(1);
    expect(res.screenshotsDeleted).toBe(1);
    expect(res.screenshotsUploaded).toBe(1);
    expect(res.diffs[0]?.appInfoAction).toBe("update");
    expect(res.diffs[0]?.versionAction).toBe("update");
    expect(res.diffs[0]?.screenshots.APP_IPHONE_67).toEqual({
      uploaded: 1,
      deleted: 1,
      unchanged: 0,
    });
  });

  it("supports deploy --sync-metadata --dry-run for Apple", async () => {
    const root = makeTempDir();
    const localeDir = join(root, "metadata/apple/en-US");
    mkdirSync(localeDir, { recursive: true });
    writeFileSync(join(localeDir, "name.txt"), "My iOS App");

    const ipaPath = join(root, "app.ipa");
    writeFileSync(ipaPath, buildMinimalIpaZip());

    const mockAgent = getMockAgent();
    mockAgent
      .get("https://privacy.example.test")
      .intercept({ path: "/policy", method: "HEAD" })
      .reply(200, "");

    const creds = createAscTestCredentials();
    writeFileSync(
      join(root, "agent-fastlane.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "my-ios-app",
        framework: "ios",
        packageManager: "pnpm",
        privacyPolicyUrl: "https://privacy.example.test/policy",
        stores: {
          apple: {
            enabled: true,
            artifactPath: "app.ipa",
            appId: creds.appId,
            bundleId: creds.bundleId,
            metadataDir: "metadata/apple",
          },
        },
      }),
    );

    const envelope = await runDeploy({
      cwd: root,
      store: "apple",
      dryRun: true,
      publish: false,
      syncMetadata: true,
      env: {
        ASC_ISSUER_ID: creds.issuerId,
        ASC_KEY_ID: creds.keyId,
        ASC_PRIVATE_KEY: creds.privateKey,
        ASC_APP_ID: creds.appId,
        ASC_BUNDLE_ID: creds.bundleId,
      },
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.status).toBe("DRY_RUN_OK");
    const stores = envelope.details.stores as Record<string, { metadata?: { status: string } }>;
    expect(stores.apple?.metadata?.status).toBe("DRY_RUN_OK");
  });
});
