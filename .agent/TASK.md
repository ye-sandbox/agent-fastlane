# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [02.2] Firefox AMO API v5 Adapter (`source-code.zip`, HS256 JWT, `listed`/`unlisted`, `release_notes`, `approval_notes`)

Implement the Firefox Add-ons (AMO) API v5 adapter (`src/adapters/amo-v5.ts`) isolated from CLI/preflight logic using direct HTTP (`fetchWithRetry`) and `node:crypto` HS256 JWT signing without shelling out to `web-ext`.

- [ ] Implement AMO v5 HS256 JWT token generation (`iss`, `jti`, `iat`, `exp`) via `node:crypto` using `AMO_API_KEY` and `AMO_API_SECRET`
- [ ] Implement multipart `.zip` upload (`/api/v5/addons/upload/`), upload status polling, and version submission (`/api/v5/addons/addon/{addonId}/versions/` or create endpoint) with `listed`/`unlisted` channel support
- [ ] Attach clean `source-code.zip` (`sourceArchivePath`) when `requiresSourceArchive` is enabled, plus `release_notes` and `approval_notes` payloads
- [ ] Enforce `dry-run` safety (payload/JWT readiness without mutating store state) and scrub all AMO keys, secrets, and JWTs from errors and structured outputs
- [ ] Add hermetic Vitest tests using `undici` `MockAgent` covering HS256 JWT, upload/polling, version creation with `source-code.zip` + notes, and error mapping
- [ ] Validate: `pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run build && git diff --check`

---

## Completed Tasks Log

> Detail: `git log`.

| Task | Title | Commit(s) | Date |
|---|---|---|---|
| `[00.0]` | Initialize `ye-sandbox/agent-fastlane` repository documentation and contracts | `500d145` | 2026-11-29 |
| `[00.1]` | Bootstrap TypeScript CLI Package, Linting, and Vitest Harness | `bc49473` | 2026-11-29 |
| `[01.1]` | Config Schema (`agent-fastlane.config.json`) & `init` Command (WXT/Vite/MV3 Auto-Detection) | `d036476` | 2026-11-29 |
| `[01.2]` | Preflight Engine (`preflight`): Quality Gates, Manifest Linter, Source-Archive Audit & Privacy URL Check | `c5174a2` | 2026-11-29 |
| `[02.1]` | Chrome Web Store API v2 Adapter (`:upload`, `:fetchStatus`, `:publish`, `dry-run`, Service Account & OAuth2) | `5ffebd2` | 2026-11-29 |

---

## Backlog (Upcoming, in priority order)

- `[02.3]` Unified `deploy` and `status` Commands with Structured `--json` Diagnostic Envelope
- `[03.1]` Author Agent `SKILL.md` & Validate End-to-End Against `zircon-extension`

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request (`[99.1]`).

---

## Future Backlog / Ideas (Unprioritized)

- Edge Add-ons store adapter (v0.2)
- Playwright/CDP `1280x800` screenshot harness for store listings (v0.2)
- Optional thin MCP Server wrapper over the CLI core (post-MVP)
