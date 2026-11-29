# agent-fastlane

> AI-first Fastlane CLI and Agent Skill for automated web extension validation, packaging, and store submissions (Chrome Web Store API v2 & Firefox AMO API v5).

---

## Why `agent-fastlane`?

Existing extension publishing tools are built for human-read CI logs, not AI agents. `agent-fastlane` bridges the last mile between a working extension build and store approval with:

- **Deterministic `--json` Envelope:** Every command outputs structured JSON (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`) so an AI agent knows whether to fix a local issue, request credentials, or ask for a one-time human action.
- **Pre-Submission Policy Preflight:** Catches missing icons, forbidden flavor permissions, leaked `.env` files in Firefox `source-code.zip`, and offline privacy URLs *before* wasting a multi-day store review.
- **Unified Store Adapters (MVP v0.1):**
  - **Chrome Web Store API v2:** `:upload`, `:fetchStatus`, `:publish`, `--dry-run`.
  - **Firefox Add-ons (AMO API v5 / `web-ext`):** signed upload with `--source-code`, `--release-notes`, and `--approval-notes`.
- **Portable Agent Skill (`SKILL.md`):** Teaches any coding agent how to run safe releases without leaking secrets.

---

## Planned CLI Surface (v0.1)

```bash
# Detect WXT/Vite/MV3 setup and generate agent-fastlane.config.json
agent-fastlane init --json

# Run quality gates, manifest audit, source-code.zip check, and privacy URL probe
agent-fastlane preflight --json

# Dry-run or publish to Chrome Web Store and Firefox AMO
agent-fastlane deploy --stores chrome,firefox --dry-run --json
agent-fastlane deploy --stores chrome,firefox --release-notes "..." --approval-notes "..." --json

# Check current review / publication status
agent-fastlane status --stores chrome,firefox --json
```

*(Alias: `afl`)*

---

## Configuration & Credentials

Copy [`.env.example`](./.env.example) to `.env` (never commit `.env`):

- **Chrome Web Store API v2:** `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, plus OAuth2 (`CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`) or `CWS_SERVICE_ACCOUNT_JSON`.
- **Firefox AMO:** `AMO_API_KEY`, `AMO_API_SECRET`, `AMO_ADDON_ID`.

> **Note on Chrome Web Store First Submission:** Google's API v2 cannot create a brand-new store item from scratch. The initial `.zip`, store description, privacy URL, and `1280x800` screenshots must be uploaded once in the Chrome Developer Dashboard to generate `CWS_EXTENSION_ID`. Every subsequent release is 100% automated.

---

## Roadmap

- **v0.1 (MVP):** TypeScript CLI, `init`, `preflight`, Chrome Web Store API v2 adapter, Firefox AMO API v5 adapter, `deploy`, `status`, `SKILL.md`, and end-to-end validation with `zircon-extension`.
- **v0.2:** Microsoft Edge Add-ons adapter, GitHub Release sideload adapter, and Playwright/CDP `1280x800` store screenshot harness.

---

## Development Governance

See [`AGENTS.md`](./AGENTS.md), [`.agent/TASK.md`](./.agent/TASK.md), [`docs/architecture.md`](./docs/architecture.md), and [`docs/adr/decisions.md`](./docs/adr/decisions.md).
