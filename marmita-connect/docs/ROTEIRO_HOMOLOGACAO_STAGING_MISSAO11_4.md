# Roteiro de Homologação Controlada em Staging — Marmita Connect (Missão 11.4)

> **REGRAS DE SEGURANÇA:** Nunca executar este roteiro contra produção. Nunca compartilhar segredos, tokens ou senhas no chat. Nunca aplicar migrations em staging sem autorização explícita.

---

## Fase 0 — Validação Obrigatória em Ambiente Online Node.js >= 22.12.0 (Pré-Staging)

Execute em runner GitHub Actions (`ubuntu-latest`, Node `22.14.0`) ou estação online com Node `>= 22.12.0`:

```bash
node --version   # Exigido >= v22.12.0
npm --version
uname -a

# 1. Gerar package-lock.json legítimo e validar todo o pipeline oficial
bash scripts/bootstrap-lockfile-and-validate.sh
```

Comandos individuais obrigatórios (com registro integral de saída, exit code e duração):
1. `npm ci` (confirmar SHA-256 do `package-lock.json` inalterado antes e depois)
2. `npm run typecheck`
3. `npm test` (Vitest real completo em `src/`)
4. `node tests/verify-missao07-af01-af11.mjs`
5. `npm run build`
6. `npm run verify:bundle` (confirmar `bundleStatus=verified`, inspeção recursiva de `.output/public` / `.vercel/output/static` / `dist/client`, ausência de segredos e nenhum valor secreto impresso)

---

## Fase 1 — Configuração do Projeto Supabase de Staging

1. Criar ou selecionar projeto Supabase **exclusivo de staging** (distinto de produção).
2. Anotar `STAGING_PROJECT_REF` e confirmar que `STAGING_PROJECT_REF != PRODUCTION_PROJECT_REF`.
3. Em **Authentication -> URL Configuration**, cadastrar a URL do **Vercel Preview** em `Site URL` e `Redirect URLs` (incluindo `/reset-password` ou rota de recuperação de acesso).
4. **Somente após autorização explícita**, aplicar as 24 migrations (`0000`–`0023`) no banco de staging e confirmar integridade contra `_journal.json`.

---

## Fase 2 — Variáveis de Ambiente (Staging / Vercel Preview)

Configure no **Vercel Preview** (escopo *Preview*, jamais sobrescrevendo *Production*) e no cofre de secrets do ambiente de execução:

| Variável | Escopo | Requisito |
| :--- | :--- | :--- |
| `VITE_SUPABASE_URL` | Public (Client + Build) | `https://<STAGING_PROJECT_REF>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Public (Client + Build) | Chave `anon`/`sb_publishable_` de staging (nunca `sb_secret_`) |
| `SUPABASE_URL` | Server-only | Mesma URL de staging |
| `SUPABASE_ANON_KEY` | Server-only | Mesma chave pública de staging |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only (secreta) | Chave service_role de staging (nunca com prefixo `VITE_`) |
| `STAGING_DATABASE_URL` | Runner de homologação | URI PostgreSQL do projeto de staging |
| `RESTORE_TEST_DATABASE_URL` | Runner de homologação | Banco descartável para restore drill |
| `PRODUCTION_PROJECT_REF` | Guardrail anti-produção | Ref do projeto de produção (bloqueio automático) |
| `STAGING_PROJECT_REF` | Guardrail anti-produção | Ref do projeto de staging |
| `CRON_SECRET` | Server-only (secreta) | Gerado via `openssl rand -hex 32` (>= 32 bytes CSPRNG) |
| `CRON_SECRET_PREVIOUS` | Server-only (opcional) | Apenas durante janela de rotação (também CSPRNG >= 32 bytes) |
| `GEMINI_API_KEY` | Server-only (secreta) | Chave de testes Gemini 2.5 Flash |
| `WHATSAPP_APP_SECRET` | Server-only (secreta) | App Secret de staging para HMAC-SHA256 |
| `WHATSAPP_VERIFY_TOKEN` | Server-only (secreta) | Token de verificação do webhook Meta |
| `WHATSAPP_ACCESS_TOKEN` | Server-only (secreta) | Token System User de sandbox/staging |
| `STAGING_CONFIRM_MARKER` | Guardrail de execução | `HOMOLOGACAO_AUTORIZADA` |
| `RESTORE_DRILL_CONFIRM_MARKER` | Guardrail de restore | `RESTORE_DRILL_AUTORIZADO` |

---

## Fase 3 — Validação do Deploy Vercel Preview e `/api/public/health`

1. Publicar branch de homologação em **Vercel Preview** (sem promover para produção).
2. Executar `GET https://<preview-url>/api/public/health` (sem cabeçalho):
   - Esperado: HTTP `200`, `status: "ok"`, `checks: { server: "ok", supabaseConfig: "ok", frontendConfig: "ok", postgresql: "ok", supabaseAuth: "ok" }`, **sem** `queue`, `configuredIntegrations` ou segredos.
3. Executar `GET https://<preview-url>/api/public/health` com `Authorization: Bearer <CRON_SECRET>`:
   - Esperado: HTTP `200`, `bundleStatus: "verified"`, `authState: "SUPABASE_AUTH_REACHABLE"`, `configDiagnostics.cronSecretStrong: true`, `dbConnected: true`, zero valores de segredos na resposta.
4. Testar estado degradado (ex.: `CRON_SECRET` inválido retorna apenas resposta pública; bundle ausente/incompleto deve retornar HTTP `503` e `frontendConfig: "unverified"`).

---

## Fase 4 — Checklist Funcional e de Segurança em Staging

| Cenário | Verificação Obrigatória | Critério de Aprovação |
| :--- | :--- | :--- |
| **1. Cadastro (Sign Up)** | Criar Usuário A (`empresa-a@staging`) e Usuário B (`empresa-b@staging`) na UI Preview | Conta criada no Supabase Auth; token Bearer enviado à Server Function; empresa + perfil + role `admin` + `financial_permissions` provisionados sem erro genérico |
| **2. Login & Sessão** | Login com credenciais válidas e inválidas | Credenciais válidas abrem dashboard; inválidas exibem erro específico com `correlationId` em log estruturado, sem vazar senha/JWT |
| **3. Logout** | Encerrar sessão e tentar acessar rota/Server Function protegida | Token revogado/removido; chamadas subsequentes rejeitadas com `401` |
| **4. Recuperação de Acesso** | Fluxo "Esqueci minha senha" -> e-mail de staging -> redefinição -> novo login | Redirecionamento válido para Preview URL; nova senha funciona |
| **5. Criação e Recuperação de Empresa (AF-01 / AF-11.8)** | Simular nova tentativa de `setupCompany` e requisições simultâneas no mesmo usuário | Idempotente: retorna mesma `company_id`, zero empresas duplicadas/órfãs; se falha no delete da perdedora, lança `ORPHAN_COMPANY_CLEANUP_FAILED` |
| **6. Isolamento Multi-Tenant & RLS** | Usuário A tenta ler/editar/excluir clientes, pedidos, pagamentos e mensagens da Empresa B (via UI, API e SQL direto com JWT) | 100% bloqueado (0 linhas retornadas / erro de permissão) |
| **7. Permissões Financeiras (AF-11.1)** | Usuário sem `can_classify`, usuário comum (`role = 'user'`) e usuário banido tentando operações financeiras | Rejeitados em `verifyRemoteSupabaseSession` / `financial_require_operator` / `is_company_admin` |
| **8. Operações Financeiras (`OK`/`OKK`)** | Registrar pedidos, classificar `OK`/`OKK`, registrar pagamento FIFO e verificar idempotência | Saldos corretos, zero duplicidade em reenvio, auditoria registrada em `financial_events` |
| **9. Webhook Meta & HMAC (AF-11.2)** | Enviar POST válido (HMAC correto), HMAC inválido, payload acima do limite real de bytes e `Content-Length` divergente | Válido aceito e enfileirado; HMAC inválido `401/403`; payload acima do limite `413` sem estourar memória |
| **10. Rate Limit (AF-11.6)** | Disparar rajada acima de `WHATSAPP_WEBHOOK_RATE_LIMIT_PER_MIN` e simular falha do backend de rate limit | Excesso bloqueado (`429`); em falha do banco em produção/staging, comportamento fail-closed com alerta `WHATSAPP_WEBHOOK_RATE_LIMIT_UNAVAILABLE` |
| **11. Logs e Alertas Estruturados** | Inspecionar logs da Vercel durante todos os testes acima | Campos `operation`, `stage`, `correlationId`, `httpStatus`, `errorCode` presentes; **zero** senhas, JWTs, `service_role`, `CRON_SECRET`, `GEMINI_API_KEY` ou telefones sem máscara LGPD |

---

## Fase 5 — Suíte Automatizada de Banco, Concorrência e Restore Drill (Staging)

Após autorização explícita e com todas as variáveis de staging configuradas:

```bash
bash scripts/run-staging-homologation.sh
```

Este script executa automaticamente:
1. Proteção multicamada anti-produção (`PRODUCTION_PROJECT_REF` vs `STAGING_PROJECT_REF`).
2. `npm ci`, `npm run typecheck`, `vitest`, `npm run build`.
3. Aplicação controlada das 24 migrations em staging.
4. Execução dupla de `tests/staging-homologation-suite.sql` (idempotência e RLS real).
5. Backup + Restore Drill (`scripts/backup-database.sh` e `scripts/verify-restore-drill.sh`) com login real no GoTrue.
6. Concorrência e carga real no PostgreSQL (`tests/staging-pg-concurrency-and-load.mjs`).
7. Teste integrado WhatsApp + Worker + Gemini 2.5 Flash (`RUN_LIVE_HOMOLOGATION=1`).
