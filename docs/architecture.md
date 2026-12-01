# Architecture — agent-fastlane

`agent-fastlane` is structured around a deterministic core operated by AI agents via `--json` output and a portable `SKILL.md`.

## Layered Design

1. **CLI Layer (`src/cli.ts`, `src/envelope.ts`)**
   - Parses commands (`init`, `preflight`, `deploy`, `status`) and global flags (`--json`, `--config`, `--dry-run`, `--help`, `--version`) using Node's `node:util` `parseArgs`.
   - Validates configuration and `process.env` schemas with `zod`.
   - Guarantees a single structured JSON object on stdout when `--json` is enabled, with all credentials scrubbed.

2. **Preflight & Policy Linter (`src/preflight/`)**
   - Runs project quality gates (`typecheck`, `test`, `lint`, `build`).
   - Audits built `manifest.json` files per store flavor (required icons, permissions, `externally_connectable` / host permissions).
   - Verifies Firefox `source-code.zip` cleanliness (no `node_modules`, `.env`, or untracked secrets).
   - Verifies privacy policy URLs return HTTP 200 via native `fetch` with explicit timeouts.

3. **Store Adapters (`src/adapters/`)**
   - Uses native `fetch` (`undici`) behind a shared HTTP client with explicit timeouts (`5–30 s`), bounded retries (max 3, full jitter, honoring `Retry-After`), and `node:crypto` JWT signing.
   - **Chrome Web Store (`cws-v2.ts`):** Uses CWS API v2 (`:upload`, `:fetchStatus`, `:publish`) with OAuth2 refresh token or Service Account RS256 JWT auth.
   - **Firefox AMO (`amo-v5.ts`):** Calls AMO API v5 directly over HTTP with HS256 JWT auth, multipart `.zip` + `source-code.zip` upload, `listed`/`unlisted` channel support, `release_notes`, and `approval_notes`.

4. **Agent Skill (`skills/agent-fastlane/SKILL.md`) & Browser Fallback (`src/config/browser-fallback.ts`)**
   - Guides AI agents through safe preflight checks, `release-notes` / `approval-notes` synthesis, `--dry-run` verification, human confirmation before production publish, and status polling.
   - When Chrome Web Store has no initial `extensionId`, `preflight`, `deploy`, and `status` fail fast with `errorCode: "MISSING_FIRST_LISTING"`, `actionRequired: "agent"`, and `details.browserFallback` (`artifactPath`, `manifestPath`, `dashboardUrl`, `privacyPolicyUrl`, `targetEnvKey`).
   - The `agent-browser` playbook in `SKILL.md` directs the agent to open an isolated `--headed` session, pause for human auth/2FA/CAPTCHA completion, upload the `.zip` via `@eN` refs, extract `CWS_EXTENSION_ID`, update `.env` or `agent-fastlane.config.json`, close the browser session, and resume `preflight` / `deploy`.
