# TASK.md — Current Task and Roadmap

> Defines WHAT needs to be done. Detailed history lives in `git log`.
> **Golden rule:** Store WHAT TO DO, not WHAT WAS DONE.

---

## Active Task

### [00.1] Bootstrap TypeScript CLI Package, Linting, and Vitest Harness

Initialize the Node.js `>=24` (Active LTS `26` target) / TypeScript 7.x pure ESM project structure for `agent-fastlane` (`bin`: `agent-fastlane` and `afl`) with strict typechecking, Biome linting, `zod` envelope validation, and hermetic Vitest scaffolding.

- [ ] Create `package.json`, `.node-version`, `tsconfig.json`, `tsconfig.build.json`, `biome.json`, and `vitest.config.ts`
- [ ] Create CLI entrypoint (`src/cli.ts`) with `--json` output envelope, credential scrubbing, and `--help` / `--version`
- [ ] Add hermetic unit tests (`undici` `MockAgent` + `disableNetConnect()`) for CLI argument parsing and JSON envelope formatting
- [ ] Update `.github/workflows/ci.yml` to run `typecheck`, `lint`, `test`, `build`, and `git diff --check` across Node `24` and `26`
- [ ] Validate: `pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run build && git diff --check` and `stack-decisions` `audit.py .`

---

## Completed Tasks Log

> Detail: `git log`.

| Task | Title | Commit(s) | Date |
|---|---|---|---|
| `[00.0]` | Initialize `ye-sandbox/agent-fastlane` repository documentation and contracts | *(pending)* | 2026-11-29 |

---

## Backlog (Upcoming, in priority order)

- `[01.1]` Config Schema (`agent-fastlane.config.json`) & `init` Command (WXT/Vite/MV3 auto-detection)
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
