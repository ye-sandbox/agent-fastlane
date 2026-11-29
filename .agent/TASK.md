# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [02.1] Chrome Web Store API v2 Adapter (`:upload`, `:fetchStatus`, `:publish`, `dry-run`, Service Account & OAuth2)

Implement the Chrome Web Store API v2 adapter (`src/adapters/cws-v2.ts`) isolated from CLI/preflight logic using the shared resilient HTTP client and `node:crypto`.

- [ ] Implement Chrome authentication providers (OAuth2 refresh-token exchange and Service Account RS256 JWT via `node:crypto`)
- [ ] Implement CWS API v2 `:upload` (`.zip` package upload), `:fetchStatus` (polling/status normalization), and `:publish` (`default` / `trustedTesters`)
- [ ] Enforce `dry-run` safety (build/validate payload and auth readiness without mutating store state) and fail-fast `MISSING_FIRST_LISTING` guard
- [ ] Scrub all tokens, secrets, and authorization headers from adapter errors and structured outputs
- [ ] Add hermetic Vitest tests using `undici` `MockAgent` covering OAuth2, Service Account JWT, `:upload`, `:fetchStatus`, `:publish`, and error mapping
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

---

## Backlog (Upcoming, in priority order)

- `[02.2]` Firefox AMO API v5 Adapter (direct HTTP + HS256 JWT with `source-code.zip`, `release_notes`, `approval_notes`)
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
