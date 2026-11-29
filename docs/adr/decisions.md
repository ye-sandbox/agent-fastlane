# Architectural Decision Records — agent-fastlane

All architectural decisions for `agent-fastlane` are recorded sequentially in this single file.

---

## ADR-001: CLI-First Architecture with Structured `--json` Output and Agent Skill

- **Date:** 2026-11-29
- **Status:** Accepted

### Context
Publishing browser extensions across Chrome Web Store and Mozilla Add-ons (AMO) involves fragmented APIs, strict review policies, source-archive requirements, and manual pre-submission checks. Existing tools (`web-ext`, `publish-browser-extension`) emit unstructured console output aimed at human CI logs, making it error-prone for AI coding agents to diagnose failures or distinguish self-fixable issues from human-only steps (such as creating the initial Chrome Web Store listing).

### Decision
1. **CLI-First (`agent-fastlane` / `afl`):** Build a standalone Node.js 20+ / TypeScript CLI with a deterministic `--json` output envelope (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`, `details`).
2. **Agent Skill (`SKILL.md`):** Pair the CLI with a portable `SKILL.md` playbook instead of requiring an always-on MCP server for infrequent release operations. A thin MCP wrapper may be added post-MVP if needed.
3. **MVP Scope (v0.1):** Support **Chrome Web Store API v2** and **Firefox AMO API v5 (`web-ext`)** with `init`, `preflight`, `deploy` (`--dry-run`), and `status`. Edge Add-ons and automated Playwright `1280x800` screenshot capture are deferred to v0.2.

### Consequences
- Any AI agent (Claude, Gemini, Codex, etc.) or CI pipeline can invoke `agent-fastlane` directly with zero MCP server overhead.
- Store adapters remain cleanly separated behind a shared TypeScript interface, making Edge or Safari adapters straightforward to add in v0.2.
