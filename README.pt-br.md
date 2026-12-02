# agent-fastlane

> CLI e Agent Skill orientados a IA para validação, empacotamento e submissão automatizada na **Chrome Web Store**, **Firefox Add-ons (AMO)**, **Google Play Store** e **Apple App Store / TestFlight**.

---

## Por que o `agent-fastlane`?

Ferramentas tradicionais de publicação são feitas para logs de CI lidos por humanos ou exigem toolchains pesadas (Ruby/Xcode CLI), não para agentes de IA. O `agent-fastlane` resolve a última milha entre o código pronto e a aprovação nas lojas com:

- **Saída `--json` Determinística:** Todo comando retorna um JSON estruturado (`ok`, `store`, `stage`, `status`, `actionRequired`, `errorCode`, `nextStep`) para o agente saber exatamente se deve corrigir algo localmente, pedir credenciais ou solicitar uma ação humana pontual.
- **Preflight Antes da Submissão:** Detecta ícones ausentes, permissões proibidas, vazamento de `.env` no `source-code.zip` do Firefox, pacotes `.aab`/`.apk`/`.ipa` inválidos e URL de privacidade fora do ar *antes* de gastar dias em uma revisão rejeitada.
- **Adapters Unificados via HTTP Nativo (Sem Ruby ou `altool`):**
  - **Chrome Web Store API v2:** `:upload`, `:fetchStatus`, `:publish`, `--dry-run`.
  - **Firefox Add-ons (AMO API v5):** upload assinado com `source-code.zip`, `release_notes` e `approval_notes`.
  - **Google Play Store (Android Publisher API v3):** JWT RS256 (Service Account), `edits` transacionais, upload de `.aab`/`.apk`, tracks (`internal`, `alpha`, `beta`, `production`), rollout gradual (`--deploy-percentage`) e notas de release.
  - **Apple App Store Connect API:** JWT ES256 (`.p8`), upload cross-platform de `.ipa` via `buildUploads`, distribuição no **TestFlight** e submissão para revisão via `reviewSubmissions`.
- **Skill Portável (`SKILL.md`):** Ensina qualquer agente a conduzir releases seguras sem expor segredos.

---

## Comandos da CLI

```bash
# Detectar projeto (WXT/Vite/MV3 ou Android/iOS) e gerar agent-fastlane.config.json
agent-fastlane init --json

# Rodar gates de qualidade, auditoria de manifest/artefatos mobile, source-code.zip e URL de privacidade
agent-fastlane preflight --json

# Dry-run ou publicação para Web Extensions
agent-fastlane deploy --stores chrome,firefox --dry-run --publish --json
agent-fastlane deploy --stores chrome,firefox --publish --release-notes "..." --approval-notes "..." --json

# Dry-run ou publicação na Google Play Store e Apple App Store / TestFlight
agent-fastlane deploy --stores play,apple --dry-run --publish --version-name 1.2.0 --build-number 42 --json
agent-fastlane deploy --stores play --publish --track production --deploy-percentage 25 --release-notes "..." --json
agent-fastlane deploy --stores apple --publish --distribution testflight --version-name 1.2.0 --build-number 42 --release-notes "..." --json

# Consultar status da revisão nas lojas
agent-fastlane status --stores chrome,firefox --json
agent-fastlane status --stores play,apple --json
```

*(Alias curto: `afl`)*

---

## Configuração e Credenciais

Copie [`.env.example`](./.env.example) para `.env` (nunca versione `.env`):

- **Chrome Web Store API v2:** `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, além de OAuth2 (`CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`) ou `CWS_SERVICE_ACCOUNT_JSON`.
- **Firefox AMO:** `AMO_API_KEY`, `AMO_API_SECRET`, `AMO_ADDON_ID`.
- **Google Play Store:** `PLAY_PACKAGE_NAME`, `PLAY_SERVICE_ACCOUNT_JSON`.
- **Apple App Store Connect:** `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY` (caminho `.p8` ou PEM inline), além de `ASC_APP_ID` ou `ASC_BUNDLE_ID`.

> **Nota sobre a primeira submissão nas lojas:** A Chrome Web Store API v2, Google Play Android Publisher API v3 e App Store Connect exigem que o registro inicial do app/extensão seja criado uma única vez no console da loja (`MISSING_FIRST_LISTING`). A partir da segunda versão, todo o fluxo é 100% automatizado.

---

## Roadmap

- **v0.1 (MVP):** CLI em TypeScript, `init`, `preflight`, adapter Chrome Web Store API v2, adapter Firefox AMO API v5, `deploy`, `status`, `SKILL.md` e validação real com o `zircon-extension`.
- **v0.2:** Adapter Microsoft Edge Add-ons, adapter de sideload via GitHub Releases e gerador automático de screenshots `1280×800` via Playwright/CDP.
