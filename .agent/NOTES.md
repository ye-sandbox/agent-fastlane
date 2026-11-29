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
| `command` | `"init" \| "preflight" \| "deploy" \| "status"` | Executed subcommand |
| `store` | `"chrome" \| "firefox" \| "all"` | Target store scope |
| `stage` | `"config" \| "preflight" \| "upload" \| "publish" \| "status"` | Lifecycle stage where execution stopped or succeeded |
| `status` | `string` | Machine-readable state (e.g., `READY`, `DRY_RUN_OK`, `PENDING_REVIEW`, `PUBLISHED`, `FAILED`) |
| `actionRequired` | `"none" \| "agent" \| "human"` | Whether an AI agent can self-remediate or a human must intervene |
| `errorCode` | `string \| null` | Canonical error code (e.g., `MISSING_FIRST_LISTING`, `MISSING_CREDENTIALS`, `POLICY_VIOLATION`) |
| `nextStep` | `string \| null` | Concise actionable instruction for the calling agent or operator |
| `details` | `Record<string, unknown>` | Store-specific payload (item IDs, upload state, check failures) |

### Store Adapter Contracts (MVP v0.1)

| Store | API / Tooling | Key Invariants |
|---|---|---|
| **Chrome Web Store** | CWS API v2 (`https://chromewebstore.googleapis.com/v2/`) | Cannot create initial listing via API; first upload must happen in Chrome Developer Dashboard to obtain `publisherId` + `extensionId`. Supports `:upload`, `:fetchStatus`, `:publish`. |
| **Firefox Add-ons (AMO)** | AMO API v5 / `web-ext sign` | Bundled/compiled extensions (Vite, WXT, Svelte, TS) MUST attach a clean `source-code.zip` (`--source-code`) excluding `node_modules`, `.env`, and build artifacts. Supports `listed` and `unlisted` channels. |

### Credential & Security Boundaries

- Credentials (`CWS_*`, `AMO_*`) MUST be read exclusively from environment variables or a local `.env` file (gitignored).
- `--json` output and error messages MUST scrub all bearer tokens, refresh tokens, client secrets, and JWT secrets.
- `deploy` MUST require explicit intent (no `--publish` side effects when `--dry-run` is passed).

---

## Pitfalls & Gotchas

- **Chrome Web Store First Submission:** Attempting `:upload` without an existing `extensionId` created manually in the dashboard must fail fast in `preflight` with `errorCode: "MISSING_FIRST_LISTING"` and `actionRequired: "human"`.
- **Firefox Source Archive Leaks:** `git archive --format=zip HEAD` is the safest default for `source-code.zip` because it excludes untracked `.env` files and `node_modules`.
