# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [01.1] Config Schema (`agent-fastlane.config.json`) & `init` Command (WXT/Vite/MV3 Auto-Detection)

Implement the `zod`-validated configuration schema (`agent-fastlane.config.json`), validated environment variable loader (`CWS_*`, `AMO_*`), and `init` subcommand with WXT/Vite/MV3 project auto-detection.

- [ ] Define `zod` schemas for `agent-fastlane.config.json` and `CWS_*` / `AMO_*` environment variables (`src/config/`)
- [ ] Implement WXT / Vite / MV3 extension project auto-detector (`src/init/`)
- [ ] Wire `agent-fastlane init` into `src/cli.ts` with deterministic `--json` envelope and `--dry-run` support
- [ ] Add hermetic unit tests covering config validation, env validation, and `init` detection across WXT, Vite, and plain MV3 fixtures
- [ ] Validate: `pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run build && git diff --check`

---

## Completed Tasks Log

> Detail: `git log`.

| Task | Title | Commit(s) | Date |
|---|---|---|---|
| `[00.0]` | Initialize `ye-sandbox/agent-fastlane` repository documentation and contracts | `500d145` | 2026-11-29 |
| `[00.1]` | Bootstrap TypeScript CLI Package, Linting, and Vitest Harness | `bc49473` | 2026-11-29 |

---

## Backlog (Upcoming, in priority order)

- `[01.2]` Preflight Engine (`preflight`): quality gates, `manifest.json` policy linter, Firefox `source-code.zip` audit, privacy URL check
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
