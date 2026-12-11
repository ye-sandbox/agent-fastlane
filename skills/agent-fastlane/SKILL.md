---
name: agent-fastlane
description: Validates, packages, and submits Chrome Web Store (API v2), Firefox Add-ons (AMO API v5), Google Play Store (Android Publisher API v3), and Apple App Store / TestFlight (App Store Connect API) releases using deterministic --json envelopes, preflight gates, --dry-run verification, and human-confirmed publication.
---

# `agent-fastlane` Release Skill

Operate `agent-fastlane` (`afl`) safely to validate, preview, submit, and monitor releases across browser extensions (Chrome Web Store API v2, Mozilla Add-ons AMO API v5) and mobile apps (Google Play Android Publisher API v3, Apple App Store Connect API / TestFlight).

## 1. Scope & Safety Invariants

- **ALWAYS pass `--json`:** Every `init`, `preflight`, `deploy`, and `status` invocation by an AI agent MUST pass `--json` so stdout emits a single deterministic JSON envelope.
- **Zero Credential Leakage:**
  - NEVER place `CWS_*`, `AMO_*`, `PLAY_*`, or `ASC_*` secrets in `agent-fastlane.config.json`, command arguments, `--release-notes`, `--approval-notes`, or git-tracked files.
  - Store secrets exclusively in `.env` (gitignored) or CI environment variables.
- **No Unconfirmed Live Publication:**
  - NEVER run `agent-fastlane deploy --publish` (without `--dry-run`) until `--dry-run --publish` succeeds AND a human explicitly confirms target stores, version/build, channel/track/distribution, rollout percentage, `--release-notes`, and `--approval-notes`.
- **Clean Firefox Source Archives:**
  - Compiled/bundled extensions (WXT, Vite, Svelte, TypeScript) MUST generate `source-code.zip` from clean tracked source (`git archive --format=zip -o <path> HEAD`), never zipping `node_modules/`, `.env*`, `.git/`, private keys, or build output (`dist/`, `.output/`).

## 2. CLI Surface & `--json` Envelope Contract

Supported commands:

```bash
agent-fastlane init [--stores chrome|firefox|play|apple|chrome,firefox|play,apple|all] [--config <path>] [--dry-run] [--force] --json
agent-fastlane preflight [--stores ...] [--config <path>] [--dry-run] --json
agent-fastlane deploy [--stores ...] [--config <path>] [--dry-run] [--publish] [--channel listed|unlisted] [--track internal|alpha|beta|production] [--distribution testflight|appstore] [--version-name <ver>] [--build-number <num>] [--deploy-percentage 1-100] [--release-notes <text>] [--approval-notes <text>] --json
agent-fastlane status [--stores ...] [--config <path>] --json
```

*(Alias: `afl`)*

Every `--json` stdout line parses to:

| Field | Type | Meaning |
|---|---|---|
| `ok` | `boolean` | `true` when the command succeeded without blocking errors |
| `command` | `"init" \| "preflight" \| "deploy" \| "status"` | Executed subcommand |
| `store` | `"chrome" \| "firefox" \| "play" \| "apple" \| "all"` (or comma list e.g. `"play,apple"`) | Target store scope |
| `stage` | `"config" \| "preflight" \| "upload" \| "publish" \| "status"` | Lifecycle stage reached or failed |
| `status` | `string` | Machine state (`READY`, `DRY_RUN_OK`, `UPLOADED`, `PENDING_REVIEW`, `IN_PROGRESS`, `TESTFLIGHT_DISTRIBUTED`, `PUBLISHED`, `PARTIAL_FAILURE`, `FAILED`) |
| `actionRequired` | `"none" \| "agent" \| "human"` | `"agent"` = self-remediate locally; `"human"` = stop and escalate |
| `errorCode` | `string \| null` | Canonical failure code when `ok === false` |
| `nextStep` | `string \| null` | Exact next action for the agent or operator |
| `details` | `Record<string, unknown>` | Structured gate, manifest/mobile artifact, archive, preview, and store status payload |

## 3. Required Environment Variables (`.env`)

- **Chrome Web Store API v2:**
  - `CWS_PUBLISHER_ID` (from Chrome Developer Dashboard Account settings)
  - `CWS_EXTENSION_ID` (created once via manual initial upload in Chrome Developer Dashboard)
  - Auth mode A (OAuth2): `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`
  - Auth mode B (Service Account): `CWS_SERVICE_ACCOUNT_JSON` (file path or inline JSON)
- **Firefox AMO API v5:**
  - `AMO_API_KEY` (JWT issuer)
  - `AMO_API_SECRET` (HS256 signing secret)
  - `AMO_ADDON_ID` (optional if declared in `manifest.json` `browser_specific_settings.gecko.id` or `stores.firefox.addonId`)
- **Google Play Store (Android Publisher API v3):**
  - `PLAY_PACKAGE_NAME` (optional if `stores.play.packageName` is set in `agent-fastlane.config.json`)
  - `PLAY_SERVICE_ACCOUNT_JSON` (file path or inline Google Cloud Service Account JSON with Play Console Release Manager access)
  - `PLAY_UPLOAD_KEYSTORE_PATH` / `PLAY_UPLOAD_CERT_PATH` (optional file paths for `preflight` signing hygiene, `.gitignore` verification, and `.pem` SHA-256 disambiguation; never store keystores or passwords inside `agent-fastlane`)
- **Apple App Store Connect API (TestFlight & App Store):**
  - `ASC_KEY_ID` (API Key ID)
  - `ASC_ISSUER_ID` (Issuer UUID)
  - `ASC_PRIVATE_KEY` (path to `AuthKey_<KEY_ID>.p8` or inline PKCS#8 PEM string)
  - `ASC_APP_ID` or `ASC_BUNDLE_ID` (at least one required, or set in `stores.apple.appId` / `stores.apple.bundleId`)

## 4. Operational Procedure

### Step 1: Detect & Configure (`init`)

1. Preview project detection without writing files:
   ```bash
   agent-fastlane init --dry-run --json
   ```
2. If `agent-fastlane.config.json` does not exist yet, generate it:
   ```bash
   agent-fastlane init --json
   ```
3. Inspect `details.config` and adapt store-specific overrides when the project uses custom build flavors or output directories (common in WXT repos):
   - Verify `stores.chrome.artifactPath` and `stores.chrome.manifestPath` point to the store-compliant flavor (for example, `dist/zircon-chromium-store.zip` and `dist/chrome-store/manifest.json` instead of default `.output/*-chrome.zip` if `wxt.config.ts` overrides `outDir`).
   - Verify `stores.firefox.artifactPath`, `stores.firefox.manifestPath`, `stores.firefox.sourceArchivePath`, and `stores.firefox.buildCommand`.
   - For mobile projects (`android`, `ios`, `mobile`), verify `stores.play` (`artifactPath`, `artifactType: "aab" | "apk"`, `packageName`, `track`) and `stores.apple` (`artifactPath`, `platform`, `bundleId` / `appId`, `distribution: "testflight" | "appstore"`, `betaGroupIds`).
   - Set `privacyPolicyUrl` when host/sensitive permissions or mobile stores are configured.

### Step 2: Run Preflight Gates (`preflight`)

1. Run full preflight (executes `qualityGates` in order `typecheck` -> `lint` -> `test` -> `build`, then audits manifests, Firefox `source-code.zip`, and `privacyPolicyUrl`):
   ```bash
   agent-fastlane preflight --stores chrome,firefox --json
   ```
   *(Pass `--dry-run` only for fast manifest/archive/privacy checks when quality gates were already verified; always run full `preflight` before real `deploy`.)*
2. Build or refresh the Firefox source archive from `HEAD` if `SOURCE_ARCHIVE_MISSING` or `SOURCE_ARCHIVE_HYGIENE_ERROR` occurs:
   ```bash
   git archive --format=zip -o <sourceArchivePath> HEAD
   ```
3. Gate check: Do NOT proceed to `deploy` unless `ok === true`.
   - If `errorCode === "MISSING_FIRST_LISTING"` (`actionRequired === "agent"`), follow **Section 5: Chrome First-Listing Fallback (`agent-browser` Playbook)** using `details.browserFallback`.
   - If `actionRequired === "human"`, stop and instruct the user with `nextStep`.
   - If `actionRequired === "agent"` for any other code, fix the reported gate/manifest/archive issue and re-run `preflight --json`.

### Step 3: Synthesize `--release-notes` & `--approval-notes`

Before running `deploy --dry-run --publish`, synthesize both strings from repo evidence (`git log`, `CHANGELOG.md`, and built `manifest.json` permissions):

1. **`--release-notes`:**
   - Summarize user-facing changes, bug fixes, and new capabilities since the previous release tag (`git log <last-tag>..HEAD --oneline` / `CHANGELOG.md`).
   - Keep concise, plain text, and free of internal repo tokens or raw stack traces.
2. **`--approval-notes`** (critical for Firefox AMO & reviewer audits):
   - **Build reproduction:** State exact Node/pnpm versions, install command, and build command used to produce the submitted `.zip` from `source-code.zip` (e.g., `Node >=24, pnpm install --frozen-lockfile && pnpm run build:firefox`).
   - **Permission justifications:** List every sensitive permission and `host_permissions` entry declared in the built manifest and explain the exact user-facing feature that requires it.
   - **Test/verification instructions:** Provide minimal deterministic steps for a store reviewer to exercise the extension safely (no fake credentials in the prompt).

### Step 4: Mandatory `--dry-run` Verification (`deploy --dry-run`)

1. Run `deploy` with `--dry-run` and `--publish` to validate credentials resolution, artifact ZIP integrity, source archive attachment, and store API request previews with zero network mutations:
   ```bash
   agent-fastlane deploy \
     --stores chrome,firefox \
     --dry-run \
     --publish \
     --release-notes "<synthesized release notes>" \
     --approval-notes "<synthesized approval notes>" \
     --json
   ```
   *(Optional flags: `--channel unlisted` for Firefox self-distribution; `--track internal|alpha|beta|production` for Google Play; `--distribution testflight|appstore` + `--version-name <ver>` + `--build-number <num>` for Apple; `--deploy-percentage 1-100` for staged CWS/Play rollouts.)*
2. Verify exit code is `0`, `ok === true`, and `status === "DRY_RUN_OK"`.
3. Inspect `details.stores.<store>.upload.requestPreview` and `details.stores.<store>.publish.requestPreview` to confirm endpoints, channel/track/distribution, source archive attachment, and rollout settings.
4. Confirm zero raw secrets appear anywhere in the stdout JSON envelope.

### Step 5: Human Confirmation Gate & Live Submission (`deploy`)

1. Present a concise release summary to the human operator and obtain explicit approval before executing a non-dry-run `--publish`:
   - Target stores (`chrome`, `firefox`, `play`, `apple`, or combinations)
   - Version(s) / build number (`details.preflight.manifests` or `--version-name` / `--build-number`)
   - Firefox channel (`listed` or `unlisted`) & attached `sourceArchivePath`
   - Google Play track (`internal`, `alpha`, `beta`, `production`) & `--deploy-percentage`
   - Apple distribution (`testflight` or `appstore`)
   - Chrome publish target (`default` or `trustedTesters`) & `--deploy-percentage` (if staged)
   - Exact `--release-notes` and `--approval-notes` text
2. **Draft upload only (safe intermediate step without publishing):**
   ```bash
   agent-fastlane deploy --stores chrome,firefox --json
   ```
3. **Full submission (only after explicit human confirmation):**
   ```bash
   agent-fastlane deploy \
     --stores chrome,firefox \
     --publish \
     --release-notes "<approved release notes>" \
     --approval-notes "<approved approval notes>" \
     --json
   ```
4. Inspect `status` (`UPLOADED`, `PENDING_REVIEW`, `PUBLISHED`, or `PARTIAL_FAILURE`) and `details.stores`.

### Step 6: Monitor Review & Publication (`status`)

1. Poll store review state on demand:
   ```bash
   agent-fastlane status --stores chrome,firefox --json
   ```
2. Interpret `status`:
   - `PUBLISHED`: Release is live across targeted stores.
   - `PENDING_REVIEW`: Submission is awaiting human/automated store review; re-check later rather than re-uploading.
   - `REJECTED`: Inspect `details.stores.<store>` rejection reason, remediate locally, bump version if required, and restart from Step 2.
   - `PARTIAL_FAILURE`: One store succeeded while the other failed; re-run targeted commands with `--stores <failed_store>` so the passing store is not redundantly resubmitted.

## 5. Chrome First-Listing Fallback (`agent-browser` Playbook)

Chrome Web Store API v2 cannot create an extension's very first listing—an initial `.zip` upload must occur in the Chrome Developer Dashboard to mint `CWS_EXTENSION_ID`. When `preflight --json`, `deploy --json`, or `status --json` returns `errorCode: "MISSING_FIRST_LISTING"` and `actionRequired: "agent"`, use `details.browserFallback`:

- `details.browserFallback.artifactPath` — Built Chrome `.zip` package path
- `details.browserFallback.manifestPath` — Built `manifest.json` path (title, version, permissions)
- `details.browserFallback.dashboardUrl` — `https://chrome.google.com/webstore/devconsole`
- `details.browserFallback.privacyPolicyUrl` — Configured privacy policy URL (if any)
- `details.browserFallback.targetEnvKey` — `"CWS_EXTENSION_ID"`

### Browser Rule for Google & Store Consoles (No T3 `preview_*`)

- **NEVER use T3 Code `preview_*` tools** (`preview_open`, etc.) or default `agent-browser --headed open` (Chrome for Testing with `--enable-automation` / `navigator.webdriver = true`) for Google Sign-In, Chrome Web Store Developer Dashboard, or Google Play Console. Google blocks both with *"This browser or app may not be secure"*.
- **ALWAYS launch real `/usr/bin/google-chrome`** without automation flags using `--remote-debugging-port=9222` and `--user-data-dir="$HOME/.agent-browser/chrome-auth"`, and attach `agent-browser --session "$SESSION" --cdp 9222`.
- **Headless / Remote VNC Access:** When running headless (no active `DISPLAY`), start a temporary `Xvfb` + `openbox` + `x11vnc` session bound to `0.0.0.0:5900` (and `websockify` + noVNC on `0.0.0.0:6080` when available) with a random one-time password. Report the `http://<host>:6080/vnc.html` URLs (explicitly noting `http://`, not `https://`) or raw VNC host/port (`5900`, for VNC desktop clients only) and the generated password in your message so the human can connect from another machine. Clean up `websockify`, `x11vnc`, `Xvfb`, `openbox`, and the temp password file after closing the session.

### Fallback Procedure

1. **Start real Chrome + remote VNC (if headless) via `afl browser` and attach `agent-browser` via CDP:**
   ```bash
   afl browser start --url "https://chrome.google.com/webstore/devconsole" --json
   SESSION="$(agent-browser session id --scope worktree --prefix cws-init)"
   agent-browser --session "$SESSION" --cdp 9222 snapshot -i -c
   ```
   - When headless (`DISPLAY` unset), `afl browser start` automatically starts `Xvfb :99`, `openbox`, `x11vnc` (`0.0.0.0:5900`), `websockify` + noVNC (`0.0.0.0:6080`, when `/usr/share/novnc` is installed), and real `google-chrome` with `--user-data-dir="$HOME/.agent-browser/chrome-auth"`, returning `details.novncUrls`, `details.novncPort`, `details.vncHosts`, `details.vncPort`, and the one-time `details.vncPin` in `nextStep`.
   - Always relay `novncUrls` (using `http://`, never `https://`) when present — or `vncHosts` + `vncPort` for a native VNC client — along with `vncPin` verbatim to the human operator. Never instruct a human to open raw port `5900` in a web browser, and never persist the one-time `vncPin` to git or `.env`.

2. **Human Auth / 2FA / CAPTCHA Pause Gate:**
   - If the snapshot shows a Google sign-in screen, 2FA prompt, or CAPTCHA/anti-bot challenge, **STOP and pause**.
   - Instruct the human operator to complete login, 2FA, or CAPTCHA directly in the headed browser window and confirm when the Chrome Developer Dashboard is visible.
   - NEVER attempt to automate, script, or bypass CAPTCHA, 2FA, or credential prompts.

3. **Upload `.zip` via `@eN` Refs (Draft Listing):**
   - Re-snapshot interactive elements:
     ```bash
     agent-browser --session "$SESSION" snapshot -i -c
     ```
   - Click the **New item** button (`@eN` from the snapshot), then re-snapshot the upload dialog.
   - Upload `details.browserFallback.artifactPath` to the `<input type="file">` ref:
     ```bash
     agent-browser --session "$SESSION" upload @eN "<details.browserFallback.artifactPath>"
     agent-browser --session "$SESSION" wait 2000
     agent-browser --session "$SESSION" snapshot -i -c
     ```
   - **Modal Upload Heuristic (Google Consoles):** Google Play Console and Chrome Web Store often render multiple `<input type="file">` elements across inactive tabs. If `upload @eN` or `upload 'input[type="file"]'` targets a hidden tab input and has no effect, scope to `[role="dialog"] input[type="file"]` (inspecting via `eval` if multiple dialog inputs exist, tagging the active one with a temporary attribute, and uploading to `[data-upload-target="1"]`).
   - Fill required Store Listing / Privacy fields using `details.browserFallback.manifestPath` and `details.browserFallback.privacyPolicyUrl`, and save the draft. Do NOT click **Submit for review** in the browser unless the human explicitly asks; saving the draft is sufficient to mint the extension ID and return control to `agent-fastlane`.

4. **Extract `extensionId` and Close Session:**
   - Read the current item URL:
     ```bash
     agent-browser --session "$SESSION" get url
     ```
   - Extract the 32-character lowercase extension ID from the dashboard URL (for example, `.../detail/<32-char-id>` or `.../items/<32-char-id>`).
   - Always close the isolated browser daemon and tear down the temporary Chrome/VNC session:
     ```bash
     agent-browser --session "$SESSION" close
     afl browser stop --json
     ```

5. **Persist `CWS_EXTENSION_ID`:**
   - Prefer writing `CWS_EXTENSION_ID=<32-char-id>` to `.env` (gitignored), or set `stores.chrome.extensionId` in `agent-fastlane.config.json`.
   - Never print secrets alongside `.env` updates.

6. **Return to `preflight` / `deploy`:**
   - Re-run `agent-fastlane preflight --stores chrome,firefox --json` (or `--stores chrome --json`) and verify `ok === true`.
   - Proceed to Step 3 (`--release-notes` / `--approval-notes`) and Step 4 (`deploy --dry-run --publish --json`).

## 6. Error Code Triage & Escalation

| `errorCode` | `actionRequired` | Action |
|---|---|---|
| `CONFIG_NOT_FOUND` / `CONFIG_PARSE_ERROR` / `CONFIG_VALIDATION_ERROR` | `agent` | Run `init --json` or fix invalid fields in `agent-fastlane.config.json` |
| `QUALITY_GATE_FAILED` | `agent` | Read `details.qualityGates.failedGate.outputTail`, fix code/tests, re-run `preflight --json` |
| `MANIFEST_NOT_FOUND` / `POLICY_VIOLATION` | `agent` | Run build script or fix manifest icons/version/`update_url`/`externally_connectable` |
| `SOURCE_ARCHIVE_MISSING` / `SOURCE_ARCHIVE_INVALID` / `SOURCE_ARCHIVE_HYGIENE_ERROR` | `agent` | Rebuild clean archive via `git archive --format=zip -o <path> HEAD` |
| `PRIVACY_URL_UNREACHABLE` | `agent` | Verify `privacyPolicyUrl` returns HTTP 200 (or check connectivity/URL) |
| `ARTIFACT_NOT_FOUND` / `INVALID_ARTIFACT` / `AMBIGUOUS_ARTIFACT` | `agent` | Rebuild extension `.zip` or narrow `stores.<store>.artifactPath` |
| `MISSING_FIRST_LISTING` | `agent` / `human` | For `chrome`, follow Section 5 (`agent-browser` Playbook) using `details.browserFallback`; for `play` or `apple`, ask human to create the initial app record in Play Console / App Store Connect |
| `MISSING_PACKAGE_NAME` / `MISSING_APPLE_APP_ID` / `MISSING_BUILD_METADATA` | `agent` | Configure `packageName` / `bundleId` / `appId` or pass `--version-name` and `--build-number` |
| `MISSING_CREDENTIALS` / `ENV_VALIDATION_ERROR` / `AUTH_FAILED` / `INVALID_SERVICE_ACCOUNT` / `INVALID_PRIVATE_KEY` | `human` | **STOP.** Ask human to populate/rotate `CWS_*`, `AMO_*`, `PLAY_*`, or `ASC_*` in `.env` |
| `RATE_LIMITED` / `TIMEOUT_ERROR` / `NETWORK_ERROR` | `agent` | Retry once with backoff; if repeated 3 times, escalate |
| `VERSION_CONFLICT` / `PUBLISH_REJECTED` | `agent` / `human` | Bump manifest version (`VERSION_CONFLICT`) or fix store rejection feedback |

**Fail-Stop Rule:** If the same stage fails **3 consecutive times** with the same `errorCode`, halt and escalate with the exact `--json` envelope (never expose secret values).

## 7. Contrast Pairs

```bash
# BAD: Publishing directly without preflight or --dry-run verification, or omitting --json
afl deploy --publish

# GOOD: Run preflight, dry-run publish preview with synthesized notes, get human approval, then publish
afl preflight --stores chrome,firefox --json
afl deploy --stores chrome,firefox --dry-run --publish --release-notes "..." --approval-notes "..." --json
# (After explicit human confirmation:)
afl deploy --stores chrome,firefox --publish --release-notes "..." --approval-notes "..." --json
afl status --stores chrome,firefox --json
```
