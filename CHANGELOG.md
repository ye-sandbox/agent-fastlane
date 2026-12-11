# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-11

### Added

- Signing and credential hygiene audit in `preflight` to validate keystore, `.p8`, and service-account configuration without exposing secrets.
- Built-in noVNC `websockify` support (`--novnc-port`) in `browser start` for remote browser-based console authentication.
- Modal upload heuristic in `SKILL.md` for handling store console upload dialogs.

## [0.1.0] - 2026-12-11

### Added

- TypeScript CLI (`agent-fastlane` / `afl`) with deterministic `--json` diagnostic envelope (`init`, `preflight`, `deploy`, `status`, `skill`, `browser`).
- Project initialization (`init`) with WXT/Vite/Manifest V3 and mobile project auto-detection, plus `zod`-validated `agent-fastlane.config.json` and environment schemas.
- Preflight validation engine (`preflight`) with manifest linting, quality gates, source-archive auditing, and privacy URL checks.
- Store adapters for Chrome Web Store API v2 (`:upload`, `:fetchStatus`, `:publish`, `dry-run`), Firefox Add-ons (AMO) API v5 (HS256 JWT, `source-code.zip`, `listed`/`unlisted` channels), Google Play Android Publisher API v3, and Apple App Store Connect API (ES256 JWT, `buildUploads`, TestFlight, `reviewSubmissions`).
- Agent skill (`SKILL.md`), `MISSING_FIRST_LISTING` browser fallback metadata, and headless VNC/real Chrome CDP `browser` workflow for Google/console sign-in.
