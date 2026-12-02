# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### `[04.3]` Apple App Store Connect API Adapter (`src/adapters/asc-v1.ts`)

- [ ] Implement ES256 JWT signing (`node:crypto`) with `.p8` key (`ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY`)
- [ ] Implement `resolveAppId` (lookup by `ASC_APP_ID` or `GET /v1/apps?filter[bundleId]=...`)
- [ ] Implement `.ipa` upload via `POST /v1/buildUploads` -> `POST /v1/buildUploadFiles` -> chunked `uploadOperations` -> `PATCH /v1/buildUploadFiles/{id}` + polling
- [ ] Support `testflight` (`betaBuildLocalizations` / `betaGroups`) and `appstore` (`appStoreVersions` + `reviewSubmissions`) with `--dry-run` `requestPreview`
- [ ] Implement `fetchStatus` (`builds`, `appStoreVersions`, `reviewSubmissions`) and export via `src/adapters/index.ts` & `src/index.ts`
- [ ] Add hermetic Vitest tests in `tests/asc-v1.test.ts` using `undici` `MockAgent` + `disableNetConnect()`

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

---

## Backlog (Upcoming, in priority order)

- `[04.4]` Unified CLI, `deploy`, and `status` Integration for `play` and `apple` Stores
- `[04.5]` Update `ADR-003`, `architecture.md`, `NOTES.md`, `SKILL.md`, `.env.example`, and `README`s for Play Store & Apple Store

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request (`[99.1]`).

---

## Future Backlog / Ideas (Unprioritized)

- Edge Add-ons store adapter (v0.2)
- Playwright/CDP `1280x800` screenshot harness for store listings (v0.2)
- Optional thin MCP Server wrapper over the CLI core (post-MVP)
