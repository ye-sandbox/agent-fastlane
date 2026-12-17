# NOTES.md — Project Decisions, Context, and Contracts

> Stores the WHY and live contracts. Detailed history lives in `git log` and `docs/adr/decisions.md`.
> **CRITICAL INVARIANT:** NEVER create task-specific headings (`## [Task XX.Y]`) in `NOTES.md`.

---

## Active Contracts

### CLI `--json` Output Envelope Contract

Every command (`init`, `preflight`, `deploy`, `status`) MUST support `--json` and emit a single deterministic JSON object on stdout:

| Field | Type | Meaning |
|---|---|---|
| `ok` | `boolean` | `true` if the command completed without blocking errors |
| `command` | `"init" \| "preflight" \| "deploy" \| "status" \| "metadata" \| "skill" \| "browser" \| "screenshots"` | Executed subcommand |
| `store` | `"chrome" \| "edge" \| "firefox" \| "play" \| "apple" \| "github" \| "all"` (or canonical comma-joined subset e.g. `"play,apple"`) | Target store scope |
| `stage` | `"config" \| "preflight" \| "metadata" \| "upload" \| "publish" \| "status" \| "skill" \| "browser" \| "screenshots"` | Lifecycle stage where execution stopped or succeeded |
| `status` | `string` | Machine-readable state (e.g., `READY`, `DRY_RUN_OK`, `UPLOADED`, `PENDING_REVIEW`, `IN_PROGRESS`, `TESTFLIGHT_DISTRIBUTED`, `PUBLISHED`, `FAILED`) |
| `actionRequired` | `"none" \| "agent" \| "human"` | Whether an AI agent can self-remediate or a human must intervene |
| `errorCode` | `string \| null` | Canonical error code (e.g., `MISSING_FIRST_LISTING`, `MISSING_CREDENTIALS`, `POLICY_VIOLATION`) |
| `nextStep` | `string \| null` | Concise actionable instruction for the calling agent or operator |
| `details` | `Record<string, unknown>` | Store-specific payload (item IDs, upload state, check failures) |

### Store Adapter Contracts

| Store | API / Tooling | Key Invariants |
|---|---|---|
| **Chrome Web Store** | CWS API v2 (`https://chromewebstore.googleapis.com/v2/`) | Cannot create initial listing via API; first upload must happen in Chrome Developer Dashboard to obtain `publisherId` + `extensionId`. Supports `:upload`, `:fetchStatus`, `:publish`. |
| **Microsoft Edge Add-ons** | Edge Add-ons API v1.1 (`https://api.addons.microsoftedge.microsoft.com`) | Uses Partner Center `ApiKey` + `X-ClientID` headers. Uploads `.zip` package to `/v1/products/{productId}/submissions/draft/package` (`202` + `Location` operation polling) and publishes via `/v1/products/{productId}/submissions`. |
| **Firefox Add-ons (AMO)** | AMO API v5 (`https://addons.mozilla.org/api/v5/`) over native `fetch` + HS256 JWT (`node:crypto`) | Bundled/compiled extensions (Vite, WXT, Svelte, TS) MUST attach a clean `source-code.zip` excluding `node_modules`, `.env`, and build artifacts. Supports `listed` and `unlisted` channels without requiring `web-ext`. |
| **Google Play Store** | Android Publisher API v3 (`https://androidpublisher.googleapis.com/androidpublisher/v3/`) + RS256 Service Account JWT | Requires initial manual app creation in Play Console (`MISSING_FIRST_LISTING` on HTTP 404). Uses transactional edits (`edits` -> `bundles`/`apks` -> `tracks` -> `:commit`) with best-effort edit cleanup on failure. |
| **Apple App Store** | App Store Connect API (`https://api.appstoreconnect.apple.com/v1/`) + ES256 JWT (`node:crypto` IEEE-P1363) | Uploads `.ipa`/`.pkg` cross-platform via `buildUploads` / `buildUploadFiles` / chunked `uploadOperations` without requiring `xcrun altool`. Supports `testflight` and `appstore` (`reviewSubmissions` with `submitted: true`). |

### HTTP, Validation & Testing Contracts

- **HTTP Client:** Native `fetch` (`undici`) only (prohibited: `axios`, `node-fetch`, `isomorphic-fetch`). Every external request MUST enforce explicit timeouts (`5–30 s`) and bounded retries (max 3 attempts, full jitter, honoring `Retry-After`, idempotent calls only, never retrying `4xx` except `408`/`429`).
- **Config & Env Validation:** Validate `agent-fastlane.config.json` and `process.env` (`CWS_*`, `EDGE_*`, `AMO_*`, `PLAY_*`, `ASC_*`) via `zod` schemas; never access unvalidated `process.env`.
- **Timestamps:** Always serialize timestamps in UTC (`new Date().toISOString()`).
- **Hermetic Tests:** Vitest setup MUST install `undici` `MockAgent` with `disableNetConnect()` so accidental outbound HTTP calls fail immediately.

### Credential & Security Boundaries

- Credentials (`CWS_*`, `EDGE_*`, `AMO_*`, `PLAY_*`, `ASC_*`) MUST be read exclusively from environment variables or a local `.env` file (gitignored).
- `--json` output and error messages MUST scrub all bearer tokens, refresh tokens, client secrets, `.p8` private keys, service account JSONs, and JWT secrets.
- `deploy` MUST require explicit intent (no `--publish` side effects when `--dry-run` is passed).

---

## Pitfalls & Gotchas

- **Chrome Web Store First Submission:** Attempting `:upload` without an existing `extensionId` created in the dashboard must fail fast in `preflight` with `errorCode: "MISSING_FIRST_LISTING"`, `actionRequired: "agent"`, and `details.browserFallback` metadata (`artifactPath`, `manifestPath`, `dashboardUrl`, `privacyPolicyUrl`, `targetEnvKey`) to support `agent-browser` or manual first-listing creation.
- **Firefox Source Archive Leaks:** `git archive --format=zip HEAD` is the safest default for `source-code.zip` because it excludes untracked `.env` files and `node_modules`.
- **Google / Store Console Browser Auth (No T3 `preview_*`):** Never use T3 Code `preview_*` tools or default `agent-browser --headed open` for Google Sign-In, Chrome Web Store Dashboard, or Google Play Console — Google blocks both with `"This browser or app may not be secure"`. Always launch real `/usr/bin/google-chrome` (without automation flags) with `--remote-debugging-port=9222` and `--user-data-dir="$HOME/.agent-browser/chrome-auth"`, and attach `agent-browser --session "$SESSION" --cdp 9222`. In headless environments (no `DISPLAY`), start `Xvfb :99` + `openbox` + `x11vnc -listen 0.0.0.0 -rfbport 5900` + `websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900` (when noVNC is installed) with a random one-time password, report the `http://<ip>:6080/vnc.html` noVNC URLs (or raw VNC IP/port for native VNC clients) and password to the human for remote login, and tear down `websockify`/VNC/Xvfb after closing the session.
