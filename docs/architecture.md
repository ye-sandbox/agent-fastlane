# Architecture — agent-fastlane

`agent-fastlane` is structured around a deterministic core operated by AI agents via `--json` output and a portable `SKILL.md`.

## Layered Design

1. **CLI Layer (`src/cli.ts`, `src/envelope.ts`)**
   - Parses commands (`init`, `preflight`, `deploy`, `status`, `skill`, `browser`, `screenshots`) and global/store flags (`--json`, `--stores`, `--config`, `--dry-run`, `--publish`, `--channel`, `--track`, `--distribution`, `--version-name`, `--build-number`, `--deploy-percentage`, `--release-notes`, `--approval-notes`, `--url`, `--cdp-port`, `--vnc-port`, `--novnc-port`, `--output-dir`, `--preset`, `--viewport`, `--transport`, `--target`, `--help`, `--version`) using Node's `node:util` `parseArgs`.
   - Validates configuration and `process.env` schemas with `zod`.
   - Guarantees a single structured JSON object on stdout when `--json` is enabled, with all credentials scrubbed (`CWS_*`, `EDGE_*`, `AMO_*`, `PLAY_*`, `ASC_*`, Bearer/Basic/ApiKey, JWT, PEM keys).

2. **Preflight & Policy Linter (`src/preflight/`)**
   - Runs project quality gates (`typecheck`, `test`, `lint`, `build`).
   - Audits built `manifest.json` files per extension store flavor (`chrome`, `edge`, `firefox`).
   - Audits mobile `.aab`/`.apk` and `.ipa` archives (`src/preflight/mobile.ts`) for valid ZIP structure, Android/iOS bundle markers, and required app identifiers (`packageName`, `bundleId`/`appId`).
   - Verifies Firefox `source-code.zip` cleanliness (no `node_modules`, `.env`, or untracked secrets).
   - Verifies privacy policy URLs return HTTP 200 via native `fetch` with explicit timeouts.

3. **Store Adapters (`src/adapters/`)**
   - Uses native `fetch` (`undici`) behind a shared HTTP client with explicit timeouts (`5–30 s`), bounded retries (max 3, full jitter, honoring `Retry-After`), and `node:crypto` JWT signing (RS256, HS256, ES256).
   - **Chrome Web Store (`cws-v2.ts`):** Uses CWS API v2 (`:upload`, `:fetchStatus`, `:publish`) with OAuth2 refresh token or Service Account RS256 JWT auth.
   - **Microsoft Edge Add-ons (`edge-v1.ts`):** Uses Edge Add-ons API v1.1 (`ApiKey` + `X-ClientID` headers) for draft `.zip` package upload, `Location` operation polling, and submission publishing.
   - **Firefox AMO (`amo-v5.ts`):** Calls AMO API v5 directly over HTTP with HS256 JWT auth, multipart `.zip` + `source-code.zip` upload, `listed`/`unlisted` channel support, `release_notes`, and `approval_notes`.
   - **Google Play Store (`play-v3.ts`):** Calls Google Play Android Publisher API v3 with Service Account RS256 JWT auth, transactional `edits` (`bundles` / `apks`), track assignment (`internal`, `alpha`, `beta`, `production`, staged `userFraction`, `releaseNotes`), and `:commit`.
   - **Apple App Store (`asc-v1.ts`):** Calls App Store Connect API v1+ with ES256 JWT auth (`.p8`), cross-platform `.ipa` upload via `buildUploads` / `buildUploadFiles` / chunked `uploadOperations`, TestFlight distribution, and App Store `reviewSubmissions`.

4. **Agent Skill (`skills/agent-fastlane/SKILL.md`) & Browser Fallback (`src/config/browser-fallback.ts`)**
   - Guides AI agents through safe preflight checks, `release-notes` / `approval-notes` synthesis, `--dry-run` verification, human confirmation before production publish, and status polling.
   - When Chrome Web Store has no initial `extensionId`, `preflight`, `deploy`, and `status` fail fast with `errorCode: "MISSING_FIRST_LISTING"`, `actionRequired: "agent"`, and `details.browserFallback` (`artifactPath`, `manifestPath`, `dashboardUrl`, `privacyPolicyUrl`, `targetEnvKey`).
   - The `agent-browser` playbook in `SKILL.md` prohibits T3 Code `preview_*` tools and default `agent-browser --headed open` for Google / store console auth (blocked by Google's *"This browser or app may not be secure"* check). Instead, it directs the agent to launch real `/usr/bin/google-chrome` with `--remote-debugging-port=9222` and `--user-data-dir="$HOME/.agent-browser/chrome-auth"` (avoiding `--enable-automation`) — starting a temporary `Xvfb` + `openbox` + `x11vnc` (`0.0.0.0:5900`) session with a random one-time password when headless (`DISPLAY` unset) so the human can connect from another machine — attach `agent-browser --session "$SESSION" --cdp 9222`, pause for human auth/2FA/CAPTCHA completion, upload the `.zip` via `@eN` refs, extract `CWS_EXTENSION_ID`, update `.env` or `agent-fastlane.config.json`, close and tear down the browser/VNC session, and resume `preflight` / `deploy`.

5. **Optional Thin MCP Server Wrapper (`src/mcp/`, `src/mcp-bin.ts`)**
   - Exposes `agent-fastlane-mcp` over stdio JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`) wrapping `runInit`, `runPreflight`, `runDeploy`, and `runStatus` without duplicating business logic.
   - Enforces strict Zod input schemas (rejecting raw credential fields) and returns the canonical `CliEnvelope` (`createEnvelope` + `scrubSecrets`/`scrubString`) as both `content[0].text` and `structuredContent`.

6. **Store Screenshot Harness (`src/screenshots/`)**
   - Captures `1280x800` (`chrome-store`, `firefox-amo`) and store-specific viewport preset (`chrome-small`, `play-phone`, `apple-iphone-67`, `apple-ipad-13`) PNG assets for web extensions (`extensionPath` resolved via `chrome-extension://<id>/...`) and web/mobile preview URLs.
   - Supports `cdp` (native WebSocket + `/json/list` with zero extra runtime dependencies), `playwright` (optional dynamic import), and `agent-browser` transports, plus `--dry-run` planning and structured `assets` / `failures` reporting in the `--json` envelope.
