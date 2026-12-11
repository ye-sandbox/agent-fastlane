# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

- (None — all planned roadmap tasks completed; release/tag `[99.1]` requires explicit human request)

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
| `[03.1]` | Author Agent `SKILL.md` & Validate End-to-End Against `zircon-extension` | `3134c1c` | 2026-11-29 |
| `[03.2]` | Browser Fallback Context for `MISSING_FIRST_LISTING` (`details.browserFallback` & `agent-browser` actionability) | `3d458b9` | 2026-12-01 |
| `[03.3]` | `agent-browser` First-Listing Playbook (`SKILL.md` & Docs) | `ee7b228` | 2026-12-01 |
| `[04.1]` | Mobile Store Schemas (`play`, `apple`), Env Validation, Standard Init Detection & Mobile Preflight | `e557571` | 2026-12-02 |
| `[04.2]` | Google Play Android Publisher API v3 Adapter (`src/adapters/play-v3.ts`) | `2fa6995` | 2026-12-02 |
| `[04.3]` | Apple App Store Connect API Adapter (`src/adapters/asc-v1.ts`) | `913caab` | 2026-12-02 |
| `[04.4]` | Unified CLI, `deploy`, and `status` Integration for `play` and `apple` Stores | `b6792d5` | 2026-12-02 |
| `[04.5]` | Update `ADR-003`, `architecture.md`, `NOTES.md`, `SKILL.md`, `.env.example`, and `README`s | `597c234` | 2026-12-02 |
| `[05.1]` | CLI Integration for `skill` and Headless VNC `browser` Commands | `e615e33` | 2026-12-11 |
| `[05.2]` | Signing & Credential Hygiene Audit + `SKILL.md` Modal Upload Heuristic | `59e5dd5` | 2026-12-11 |

---

## Backlog (Upcoming, in priority order)

- (Empty — all planned roadmap tasks promoted)

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request (`[99.1]`).

---

## Future Backlog / Ideas (Unprioritized)

- Edge Add-ons store adapter (v0.2)
- Playwright/CDP `1280x800` screenshot harness for store listings (v0.2)
- Optional thin MCP Server wrapper over the CLI core (post-MVP)
