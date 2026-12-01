# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

- [ ] `[03.3]` **`agent-browser` First-Listing Playbook (`SKILL.md` & Docs):** Document the `agent-browser` fallback workflow in `skills/agent-fastlane/SKILL.md` (isolated session, `--headed` auth/2FA/CAPTCHA human pause gate, `.zip` upload via `@eN` refs, `extensionId` extraction, `.env`/config update, and return to `preflight`/`deploy`), and update `docs/architecture.md`.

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
