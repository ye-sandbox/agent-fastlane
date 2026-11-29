# agent-fastlane

> CLI e Agent Skill orientados a IA (o "Fastlane" para Web Extensions) para validação, empacotamento e submissão automatizada na Chrome Web Store (API v2) e Firefox Add-ons (AMO API v5).

---

## Por que o `agent-fastlane`?

Ferramentas tradicionais de publicação são feitas para logs de CI lidos por humanos, não para agentes de IA. O `agent-fastlane` resolve a última milha entre o código pronto e a aprovação nas lojas com:

- **Saída `--json` Determinística:** Todo comando retorna um JSON estruturado (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`) para o agente saber exatamente se deve corrigir algo localmente, pedir credenciais ou solicitar uma ação humana pontual.
- **Preflight Antes da Submissão:** Detecta ícones ausentes, permissões proibidas para um flavor, vazamento de `.env` no `source-code.zip` do Firefox e URL de privacidade fora do ar *antes* de gastar dias em uma revisão rejeitada.
- **Adapters Unificados (MVP v0.1):**
  - **Chrome Web Store API v2:** `:upload`, `:fetchStatus`, `:publish`, `--dry-run`.
  - **Firefox Add-ons (AMO API v5 / `web-ext`):** upload assinado com `--source-code`, `--release-notes` e `--approval-notes`.
- **Skill Portável (`SKILL.md`):** Ensina qualquer agente a conduzir releases seguras sem expor segredos.

---

## Comandos Planejados (v0.1)

```bash
# Detectar projeto WXT/Vite/MV3 e gerar agent-fastlane.config.json
agent-fastlane init --json

# Rodar gates de qualidade, auditoria de manifest, source-code.zip e URL de privacidade
agent-fastlane preflight --json

# Dry-run ou publicação na Chrome Web Store e Firefox AMO
agent-fastlane deploy --stores chrome,firefox --dry-run --json
agent-fastlane deploy --stores chrome,firefox --release-notes "..." --approval-notes "..." --json

# Consultar status da revisão nas lojas
agent-fastlane status --stores chrome,firefox --json
```

*(Alias curto: `afl`)*

---

## Configuração e Credenciais

Copie [`.env.example`](./.env.example) para `.env` (nunca versione `.env`):

- **Chrome Web Store API v2:** `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, além de OAuth2 (`CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`) ou `CWS_SERVICE_ACCOUNT_JSON`.
- **Firefox AMO:** `AMO_API_KEY`, `AMO_API_SECRET`, `AMO_ADDON_ID`.

> **Nota sobre a primeira submissão na Chrome Web Store:** A API v2 do Google não cria um item novo do zero. O primeiro `.zip`, descrição, URL de privacidade e screenshots `1280×800` devem ser enviados uma única vez no Chrome Developer Dashboard para gerar o `CWS_EXTENSION_ID`. Da versão 2 em diante, tudo é 100% automatizado.

---

## Roadmap

- **v0.1 (MVP):** CLI em TypeScript, `init`, `preflight`, adapter Chrome Web Store API v2, adapter Firefox AMO API v5, `deploy`, `status`, `SKILL.md` e validação real com o `zircon-extension`.
- **v0.2:** Adapter Microsoft Edge Add-ons, adapter de sideload via GitHub Releases e gerador automático de screenshots `1280×800` via Playwright/CDP.
