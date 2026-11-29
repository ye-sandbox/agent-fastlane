# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [03.1] Author Agent `SKILL.md` & Validate End-to-End Against `zircon-extension`

Create the portable AI agent skill (`skills/agent-fastlane/SKILL.md`) and validate the full `agent-fastlane` workflow (`init`, `preflight`, `deploy --dry-run`, `status`) against `zircon-extension`.

- [ ] Author `skills/agent-fastlane/SKILL.md` covering preflight gating, `release-notes` / `approval-notes` synthesis, `--dry-run` verification, human confirmation before `--publish`, and `status` polling
- [ ] Validate `agent-fastlane` end-to-end against `zircon-extension` (`init --dry-run`, `preflight --json`, `deploy --dry-run --json`) without mutating store listings
- [ ] Verify all `--json` envelopes, secret scrubbing, and exit codes in the end-to-end run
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
| `[02.2]` | Firefox AMO API v5 Adapter (`source-code.zip`, HS256 JWT, `listed`/`unlisted`, `release_notes`, `approval_notes`) | `b418593` | 2026-11-29 |
| `[02.3]` | Unified `deploy` and `status` Commands with Structured `--json` Diagnostic Envelope | `a7d8dc8` | 2026-11-29 |

---

## Backlog (Upcoming, in priority order)

- (Empty — all planned MVP tasks promoted)

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request (`[99.1]`).

---

## Future Backlog / Ideas (Unprioritized)

- Edge Add-ons store adapter (v0.2)
- Playwright/CDP `1280x800` screenshot harness for store listings (v0.2)
- Optional thin MCP Server wrapper over the CLI core (post-MVP)
