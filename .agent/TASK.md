# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [02.3] Unified `deploy` and `status` Commands with Structured `--json` Diagnostic Envelope

Wire the Chrome Web Store v2 and Firefox AMO v5 adapters into the CLI (`deploy` and `status` commands) behind preflight gating, `--dry-run` safety, and deterministic `--json` output envelopes.

- [ ] Implement `deploy` command (`src/deploy/` + `src/cli.ts`) orchestrating preflight checks, `--stores` filtering (`chrome`, `firefox`, `all`), `--dry-run` vs explicit `--publish`, and Chrome/Firefox upload + publish flows
- [ ] Support `--release-notes` / `--approval-notes` flags (and `--channel` / `--deploy-percentage` overrides where applicable) with full secret scrubbing in `--json` output
- [ ] Implement `status` command (`src/status/` + `src/cli.ts`) querying Chrome `:fetchStatus` and Firefox AMO addon status and emitting unified `--json` diagnostics
- [ ] Ensure fail-fast exit codes and `actionRequired` (`agent` vs `human`) classification for `MISSING_FIRST_LISTING`, `MISSING_CREDENTIALS`, preflight failures, and store API errors
- [ ] Add hermetic Vitest tests using `undici` `MockAgent` covering `deploy --dry-run`, `deploy --publish`, `status`, multi-store partial failures, and CLI `--json` contracts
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

---

## Backlog (Upcoming, in priority order)

- `[03.1]` Author Agent `SKILL.md` & Validate End-to-End Against `zircon-extension`

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request (`[99.1]`).

---

## Future Backlog / Ideas (Unprioritized)

- Edge Add-ons store adapter (v0.2)
- Playwright/CDP `1280x800` screenshot harness for store listings (v0.2)
- Optional thin MCP Server wrapper over the CLI core (post-MVP)
