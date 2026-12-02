# Architectural Decision Records — agent-fastlane

All architectural decisions for `agent-fastlane` are recorded sequentially in this single file.

---

## ADR-001: CLI-First Architecture with Structured `--json` Output and Agent Skill

- **Date:** 2026-11-29
- **Status:** Accepted

### Context
Publishing browser extensions across Chrome Web Store and Mozilla Add-ons (AMO) involves fragmented APIs, strict review policies, source-archive requirements, and manual pre-submission checks. Existing tools (`web-ext`, `publish-browser-extension`) emit unstructured console output aimed at human CI logs, making it error-prone for AI coding agents to diagnose failures or distinguish self-fixable issues from human-only steps (such as creating the initial Chrome Web Store listing).

### Decision
1. **CLI-First (`agent-fastlane` / `afl`):** Build a standalone Node.js 20+ / TypeScript CLI with a deterministic `--json` output envelope (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`, `details`).
2. **Agent Skill (`SKILL.md`):** Pair the CLI with a portable `SKILL.md` playbook instead of requiring an always-on MCP server for infrequent release operations. A thin MCP wrapper may be added post-MVP if needed.
3. **MVP Scope (v0.1):** Support **Chrome Web Store API v2** and **Firefox AMO API v5 (`web-ext`)** with `init`, `preflight`, `deploy` (`--dry-run`), and `status`. Edge Add-ons and automated Playwright `1280x800` screenshot capture are deferred to v0.2.

### Consequences
- Any AI agent (Claude, Gemini, Codex, etc.) or CI pipeline can invoke `agent-fastlane` directly with zero MCP server overhead.
- Store adapters remain cleanly separated behind a shared TypeScript interface, making Edge or Safari adapters straightforward to add in v0.2.

---

## ADR-002: Modern TypeScript Toolchain, Node.js >=24 Floor (LTS 26 CI), Native HTTP, and Hermetic Testing

- **Date:** 2026-11-29
- **Status:** Accepted (supersedes the Node.js 20+ runtime floor in ADR-001)

### Context
`agent-fastlane` targets web extension repositories (WXT, Vite, MV3) that already use Node.js and `pnpm`. Under `ye-sandbox` `stack-decisions` policy, Node.js 20 is EOL and the minimum supported Node floor is `24` with Active LTS `26` as the greenfield target. Additionally, keeping the dependency tree minimal avoids supply-chain bloat and guarantees deterministic `--json` error envelopes for AI agents.

### Decision
1. **Runtime Floor & CI Matrix:** Declare `"engines": { "node": ">=24" }` (matching the `stack-decisions` floor and local Node 24 LTS) and run CI across Node `24` and `26` (Active LTS) using `pnpm` pinned via `packageManager`.
2. **Strict Pure ESM TypeScript:** Enforce `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, and `erasableSyntaxOnly` (compatible with Node 24+ native type stripping).
3. **Single Linter/Formatter:** Standardize on **Biome** (`biome check .`) with `noExplicitAny: "error"` instead of ESLint + Prettier.
4. **Minimal Runtime Dependencies:**
   - Use **`zod`** to validate `agent-fastlane.config.json`, CLI envelopes, and `process.env` (`CWS_*`, `AMO_*`).
   - Use Node's built-in `node:util` `parseArgs` for CLI parsing so invalid arguments always produce deterministic `--json` envelopes with zero extra dependencies.
   - Use native **`fetch` (`undici`)** and **`node:crypto`** (RS256/HS256 JWT signing) to talk directly to both **Chrome Web Store API v2** and **Firefox AMO API v5**, avoiding `axios`, `node-fetch`, and shelling out to `web-ext`.
5. **Hermetic Test Suite:** Configure **Vitest** with a global setup using `undici` `MockAgent` + `disableNetConnect()` so any accidental live network call fails tests immediately.

### Consequences
- Zero `stack-decisions` exceptions required (`audit.py .` exits 0).
- Both Node 24 LTS and Node 26 Active LTS extension repositories can execute `agent-fastlane` without engine mismatches.
- Direct HTTP integration with AMO API v5 yields clean, structured error codes and eliminates legacy `web-ext` transitive dependencies.

---

## ADR-003: Cross-Platform Mobile Store Support (Google Play Publisher v3 & Apple App Store Connect API)

- **Date:** 2026-12-02
- **Status:** Accepted

### Context
Mobile releases to Google Play Store and Apple App Store traditionally rely on Ruby-based `fastlane` (`supply` / `deliver` / `pilot`) or macOS-only binaries (`xcrun altool` / `iTMSTransporter`), preventing Linux CI runners or lightweight TypeScript AI-agent toolchains from executing deterministic `--json` preflight, upload, and submission flows.

### Decision
1. **Google Play Android Publisher API v3 (`src/adapters/play-v3.ts`):** Communicate directly over native `fetch` using Service Account RS256 JWTs (`https://www.googleapis.com/auth/androidpublisher` scope) and transactional edits (`POST /edits` -> `bundles` / `apks` upload -> `tracks/{track}` -> `:commit`), with best-effort `DELETE /edits/{editId}` cleanup on failures.
2. **Apple App Store Connect API (`src/adapters/asc-v1.ts`):** Communicate directly over native `fetch` using ES256 JWTs signed via `node:crypto` (`dsaEncoding: "ieee-p1363"`, `.p8` key, `ASC_KEY_ID`, `ASC_ISSUER_ID`). Upload `.ipa`/`.pkg` binaries cross-platform via Apple's Build Upload API (`POST /v1/buildUploads` -> `POST /v1/buildUploadFiles` -> chunked `uploadOperations` PUT -> `PATCH /v1/buildUploadFiles/{id}`), and submit releases either to **TestFlight** (`betaBuildLocalizations`, `betaGroups`) or **App Store Review** (`appStoreVersions`, `appStoreVersionLocalizations`, `appStoreReviewDetails`, `reviewSubmissions` with `submitted: true`).
3. **Standard Toolchain Alignment:** Project detection (`init`) and `preflight` focus on standard Android (`build.gradle*`, `.aab`/`.apk`) and iOS (`.xcodeproj`/`.xcworkspace`, `.ipa`) layouts rather than embedding third-party framework wrappers.

### Consequences
- Works identically on Linux, macOS, and Windows with zero Ruby, Xcode CLI, or Transporter runtime dependencies for store upload and submission.
- Preserves the single deterministic `--json` envelope and hermetic `undici` `MockAgent` testability across all four store adapters (`chrome`, `firefox`, `play`, `apple`).
