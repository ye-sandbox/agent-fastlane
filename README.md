# agent-fastlane

> AI-first Fastlane CLI and Agent Skill for automated validation, packaging, and store submissions across **Chrome Web Store**, **Firefox Add-ons (AMO)**, **Google Play Store**, and **Apple App Store / TestFlight**.

---

## Why `agent-fastlane`?

Existing publishing tools are built for human-read CI logs or heavy Ruby/Xcode toolchains, not AI agents. `agent-fastlane` bridges the last mile between a working build and store approval with:

- **Deterministic `--json` Envelope:** Every command outputs structured JSON (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`) so an AI agent knows whether to fix a local issue, request credentials, or ask for a one-time human action.
- **Pre-Submission Policy Preflight:** Catches missing icons, forbidden extension flavor permissions, leaked `.env` files in Firefox `source-code.zip`, invalid `.aab`/`.apk`/`.ipa` archives, and offline privacy URLs *before* wasting a multi-day store review.
- **Unified Native HTTP Store Adapters (Zero Ruby/Xcode CLI Bloat):**
  - **Chrome Web Store API v2:** `:upload`, `:fetchStatus`, `:publish`, `--dry-run`.
  - **Firefox Add-ons (AMO API v5):** signed upload with `source-code.zip`, `release_notes`, and `approval_notes`.
  - **Google Play Store (Android Publisher API v3):** Service Account RS256 JWT, transactional `edits`, `.aab`/`.apk` upload, `internal`/`alpha`/`beta`/`production` tracks, staged rollout (`--deploy-percentage`), and release notes.
  - **Apple App Store Connect API:** ES256 `.p8` JWT, cross-platform `.ipa` upload via `buildUploads`, **TestFlight** distribution, and **App Store** `reviewSubmissions`.
- **Portable Agent Skill (`SKILL.md`):** Teaches any coding agent how to run safe releases without leaking secrets.

---

## CLI Surface

```bash
# Detect project setup (WXT/Vite/MV3 or Android/iOS) and generate agent-fastlane.config.json
agent-fastlane init --json

# Run quality gates, manifest / mobile archive audit, source-code.zip check, and privacy URL probe
agent-fastlane preflight --json

# Dry-run or publish to Web Extension stores
agent-fastlane deploy --stores chrome,firefox --dry-run --publish --json
agent-fastlane deploy --stores chrome,firefox --publish --release-notes "..." --approval-notes "..." --json

# Dry-run or publish to Google Play Store and Apple App Store / TestFlight
agent-fastlane deploy --stores play,apple --dry-run --publish --version-name 1.2.0 --build-number 42 --json
agent-fastlane deploy --stores play --publish --track production --deploy-percentage 25 --release-notes "..." --json
agent-fastlane deploy --stores apple --publish --distribution testflight --version-name 1.2.0 --build-number 42 --release-notes "..." --json

# Check current review / publication status
agent-fastlane status --stores chrome,firefox --json
agent-fastlane status --stores play,apple --json
```

*(Alias: `afl`)*

---

## Configuration & Credentials

Copy [`.env.example`](./.env.example) to `.env` (never commit `.env`):

- **Chrome Web Store API v2:** `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, plus OAuth2 (`CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`) or `CWS_SERVICE_ACCOUNT_JSON`.
- **Firefox AMO:** `AMO_API_KEY`, `AMO_API_SECRET`, `AMO_ADDON_ID`.
- **Google Play Store:** `PLAY_PACKAGE_NAME`, `PLAY_SERVICE_ACCOUNT_JSON`.
- **Apple App Store Connect:** `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY` (`.p8` path or PEM), plus `ASC_APP_ID` or `ASC_BUNDLE_ID`.

> **Note on Initial Store Listings:** Google Chrome Web Store API v2, Google Play Android Publisher API v3, and Apple App Store Connect require the very first listing/package record to be created once in the store console before automated API uploads succeed (`MISSING_FIRST_LISTING`). Every subsequent release is 100% automated.

---

## Roadmap

- **v0.1 (MVP):** TypeScript CLI, `init`, `preflight`, Chrome Web Store API v2 adapter, Firefox AMO API v5 adapter, `deploy`, `status`, `SKILL.md`, and end-to-end validation with `zircon-extension`.
- **v0.2:** Microsoft Edge Add-ons adapter, GitHub Release sideload adapter, and Playwright/CDP `1280x800` store screenshot harness.

---

## Development Governance

See [`AGENTS.md`](./AGENTS.md), [`.agent/TASK.md`](./.agent/TASK.md), [`docs/architecture.md`](./docs/architecture.md), and [`docs/adr/decisions.md`](./docs/adr/decisions.md).
