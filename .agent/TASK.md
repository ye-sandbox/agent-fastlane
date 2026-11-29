# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [01.2] Preflight Engine (`preflight`): Quality Gates, Manifest Linter, Source-Archive Audit & Privacy URL Check

Implement the `preflight` validation engine to catch store policy issues, leaked files, missing icons/listings, and offline privacy URLs before any upload.

- [ ] Implement quality gate runner (`typecheck`, `lint`, `test`, `build`) from `agent-fastlane.config.json` (`src/preflight/`)
- [ ] Implement per-store `manifest.json` policy linter (MV3 checks, required icons, host/flavor permissions, Chrome `MISSING_FIRST_LISTING` check)
- [ ] Implement Firefox `source-code.zip` hygiene audit (detect `node_modules`, `.env`, secrets, and untracked build artifacts)
- [ ] Implement privacy policy URL HTTP 200 probe via native `fetch` (`undici`) with explicit timeout and bounded retries
- [ ] Wire `agent-fastlane preflight` into `src/cli.ts` with deterministic `--json` envelope and hermetic Vitest tests (mocked HTTP via `undici` `MockAgent`)
- [ ] Validate: `pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run build && git diff --check`

---

## Completed Tasks Log

> Detail: `git log`.

| Task | Title | Commit(s) | Date |
|---|---|---|---|
| `[00.0]` | Initialize `ye-sandbox/agent-fastlane` repository documentation and contracts | `500d145` | 2026-11-29 |
| `[00.1]` | Bootstrap TypeScript CLI Package, Linting, and Vitest Harness | `bc49473` | 2026-11-29 |
| `[01.1]` | Config Schema (`agent-fastlane.config.json`) & `init` Command (WXT/Vite/MV3 Auto-Detection) | `d036476` | 2026-11-29 |

---

## Backlog (Upcoming, in priority order)

- `[02.1]` Chrome Web Store API v2 Adapter (`:upload`, `:fetchStatus`, `:publish`, `dry-run`, Service Account & OAuth2)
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
