---
name: agent-fastlane
description: Validates, packages, and submits Chrome Web Store (API v2) and Firefox Add-ons (AMO API v5) browser extensions using deterministic --json envelopes, preflight gates, --dry-run verification, and human-confirmed publication.
---

# `agent-fastlane` Release Skill

Operate `agent-fastlane` (`afl`) safely to validate, package, preview, submit, and monitor browser extension releases for Chrome Web Store (API v2) and Mozilla Add-ons (AMO API v5).

## 1. Scope & Safety Invariants

- **ALWAYS pass `--json`:** Every `init`, `preflight`, `deploy`, and `status` invocation by an AI agent MUST pass `--json` so stdout emits a single deterministic JSON envelope.
- **Zero Credential Leakage:**
  - NEVER place `CWS_*` or `AMO_*` secrets in `agent-fastlane.config.json`, command arguments, `--release-notes`, `--approval-notes`, or git-tracked files.
  - Store secrets exclusively in `.env` (gitignored) or CI environment variables.
- **No Unconfirmed Live Publication:**
  - NEVER run `agent-fastlane deploy --publish` (without `--dry-run`) until `--dry-run --publish` succeeds AND a human explicitly confirms target stores, version, channel, rollout percentage, `--release-notes`, and `--approval-notes`.
- **Clean Firefox Source Archives:**
  - Compiled/bundled extensions (WXT, Vite, Svelte, TypeScript) MUST generate `source-code.zip` from clean tracked source (`git archive --format=zip -o <path> HEAD`), never zipping `node_modules/`, `.env*`, `.git/`, private keys, or build output (`dist/`, `.output/`).

## 2. CLI Surface & `--json` Envelope Contract

Supported commands:

```bash
agent-fastlane init [--stores chrome|firefox|chrome,firefox|all] [--config <path>] [--dry-run] [--force] --json
agent-fastlane preflight [--stores ...] [--config <path>] [--dry-run] --json
agent-fastlane deploy [--stores ...] [--config <path>] [--dry-run] [--publish] [--channel listed|unlisted] [--deploy-percentage 1-100] [--release-notes <text>] [--approval-notes <text>] --json
agent-fastlane status [--stores ...] [--config <path>] --json
```

*(Alias: `afl`)*

Every `--json` stdout line parses to:

| Field | Type | Meaning |
|---|---|---|
| `ok` | `boolean` | `true` when the command succeeded without blocking errors |
| `command` | `"init" \| "preflight" \| "deploy" \| "status"` | Executed subcommand |
| `store` | `"chrome" \| "firefox" \| "all"` | Target store scope |
| `stage` | `"config" \| "preflight" \| "upload" \| "publish" \| "status"` | Lifecycle stage reached or failed |
| `status` | `string` | Machine state (`READY`, `DRY_RUN_OK`, `UPLOADED`, `PENDING_REVIEW`, `PUBLISHED`, `PARTIAL_FAILURE`, `FAILED`) |
| `actionRequired` | `"none" \| "agent" \| "human"` | `"agent"` = self-remediate locally; `"human"` = stop and escalate |
| `errorCode` | `string \| null` | Canonical failure code when `ok === false` |
| `nextStep` | `string \| null` | Exact next action for the agent or operator |
| `details` | `Record<string, unknown>` | Structured gate, manifest, archive, preview, and store status payload |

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
   - Set `privacyPolicyUrl` when host or sensitive permissions are declared.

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
   - If `actionRequired === "human"` (e.g., `MISSING_FIRST_LISTING`), stop and instruct the user with `nextStep`.
   - If `actionRequired === "agent"`, fix the reported gate/manifest/archive issue and re-run `preflight --json`.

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
   *(Optional flags: `--channel unlisted` for self-distributed Firefox XPI signing; `--deploy-percentage 10` for staged CWS rollout.)*
2. Verify exit code is `0`, `ok === true`, and `status === "DRY_RUN_OK"`.
3. Inspect `details.stores.chrome.upload.requestPreview`, `details.stores.chrome.publish.requestPreview`, `details.stores.firefox.upload.requestPreview`, and `details.stores.firefox.publish.requestPreview` to confirm endpoints, channel, source archive attachment, and rollout settings.
4. Confirm zero raw secrets appear anywhere in the stdout JSON envelope.

### Step 5: Human Confirmation Gate & Live Submission (`deploy`)

1. Present a concise release summary to the human operator and obtain explicit approval before executing a non-dry-run `--publish`:
   - Target stores (`chrome`, `firefox`, or `chrome,firefox`)
   - Extension version(s) from `details.preflight.manifests`
   - Firefox channel (`listed` or `unlisted`) & attached `sourceArchivePath`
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

## 5. Error Code Triage & Escalation

| `errorCode` | `actionRequired` | Action |
|---|---|---|
| `CONFIG_NOT_FOUND` / `CONFIG_PARSE_ERROR` / `CONFIG_VALIDATION_ERROR` | `agent` | Run `init --json` or fix invalid fields in `agent-fastlane.config.json` |
| `QUALITY_GATE_FAILED` | `agent` | Read `details.qualityGates.failedGate.outputTail`, fix code/tests, re-run `preflight --json` |
| `MANIFEST_NOT_FOUND` / `POLICY_VIOLATION` | `agent` | Run build script or fix manifest icons/version/`update_url`/`externally_connectable` |
| `SOURCE_ARCHIVE_MISSING` / `SOURCE_ARCHIVE_INVALID` / `SOURCE_ARCHIVE_HYGIENE_ERROR` | `agent` | Rebuild clean archive via `git archive --format=zip -o <path> HEAD` |
| `PRIVACY_URL_UNREACHABLE` | `agent` | Verify `privacyPolicyUrl` returns HTTP 200 (or check connectivity/URL) |
| `ARTIFACT_NOT_FOUND` / `INVALID_ARTIFACT` / `AMBIGUOUS_ARTIFACT` | `agent` | Rebuild extension `.zip` or narrow `stores.<store>.artifactPath` |
| `MISSING_FIRST_LISTING` | `human` | **STOP.** Ask human to upload the initial item in Chrome Developer Dashboard and set `CWS_EXTENSION_ID` |
| `MISSING_CREDENTIALS` / `ENV_VALIDATION_ERROR` / `AUTH_FAILED` / `INVALID_SERVICE_ACCOUNT` | `human` | **STOP.** Ask human to populate/rotate `CWS_*` or `AMO_*` in `.env` |
| `RATE_LIMITED` / `TIMEOUT_ERROR` / `NETWORK_ERROR` | `agent` | Retry once with backoff; if repeated 3 times, escalate |
| `VERSION_CONFLICT` / `PUBLISH_REJECTED` | `agent` / `human` | Bump manifest version (`VERSION_CONFLICT`) or fix store rejection feedback |

**Fail-Stop Rule:** If the same stage fails **3 consecutive times** with the same `errorCode`, halt and escalate with the exact `--json` envelope (never expose secret values).

## 6. Contrast Pairs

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
