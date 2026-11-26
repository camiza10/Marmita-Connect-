# Proposta Técnica Preliminar — Migration 0024 (NÃO APLICADA / NÃO CRIADA)

> **AVISO OBRIGATÓRIO (MISSÃO 11.4):** Este documento contém exclusivamente a **análise técnica preliminar e proposta de desenho** da futura Migration `0024_atomic_company_provisioning_rpc.sql`. **Nenhum arquivo `.sql` foi criado em `drizzle/migrations/` e `drizzle/migrations/meta/_journal.json` permanece intacto.** A criação e aplicação em staging dependem de autorização explícita.

---

## 1. Auditoria do Schema Real (Migrations `0000`–`0023`)

Todos os nomes de tabelas, colunas, tipos, constraints, políticas e funções abaixo foram verificados diretamente nos arquivos `drizzle/migrations/0000`–`0023`:

| Objeto Real | Colunas / Assinatura Verificada | Constraints & Privilégios Atuais |
| :--- | :--- | :--- |
| `public.companies` | `id uuid PK`, `name text NOT NULL`, `phone text`, `default_unit_price numeric(10,2) DEFAULT 20.00`, `price_p numeric DEFAULT 19.00`, `price_m numeric DEFAULT 19.50`, `price_g numeric DEFAULT 20.00`, `whatsapp_connected boolean DEFAULT false`, `created_at timestamptz` | `CHECK (price_p/m/g >= 0)`; `authenticated` tem `SELECT` e `UPDATE (name, phone, default_unit_price, price_p, price_m, price_g)` (0022); `INSERT`/`DELETE` revogados de `anon, authenticated`; trigger `companies_guard_admin_update`. |
| `public.profiles` | `id uuid PK` (= `auth.uid()`), `company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE`, `full_name text`, `email text`, `created_at timestamptz` | **`company_id` é `NOT NULL`**; `authenticated` tem apenas `SELECT, UPDATE` (0001), **sem `INSERT`**; RLS `"own profile select"` e `"own profile update"`. |
| `public.user_roles` | `id uuid PK`, `user_id uuid NOT NULL`, `role public.app_role NOT NULL` (`enum ('admin','user')`) | `UNIQUE (user_id, role)`; `authenticated` tem apenas `SELECT` (0001); RLS `"own roles"`. |
| `public.financial_permissions` | `company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE`, `user_id uuid NOT NULL`, `can_classify boolean NOT NULL DEFAULT true` | `PRIMARY KEY (company_id, user_id)` (0010); `authenticated` tem apenas `SELECT`; RLS `financial_permission_own_read`. |
| Funções existentes | `public.current_company_id()`, `public.has_role(uuid, public.app_role)`, `public.is_company_admin(uuid)`, `public.financial_require_operator()`, `public.update_company_prices(...)`, `public.upsert_company_customer(...)` | Todas com `REVOKE ALL FROM PUBLIC, anon` e `GRANT EXECUTE TO authenticated, service_role`. |

---

## 2. Avaliação dos 14 Pontos Obrigatórios

1. **Uso de `SECURITY DEFINER`:** Necessário porque `authenticated` não possui `INSERT` em `public.companies`, `public.profiles`, `public.user_roles` nem `public.financial_permissions`. Deve pertencer a `postgres` (ou role proprietária do schema) e restringir rigorosamente todas as operações ao `auth.uid()` autenticado.
2. **`search_path` fixo e seguro:** Obrigatório `SET search_path = pg_catalog, public` na definição da função, impedindo ataque de shadowing de objetos/funções.
3. **Validação obrigatória de `auth.uid()`:** `v_user_id := auth.uid(); IF v_user_id IS NULL THEN RAISE EXCEPTION 'Autenticação obrigatória' USING ERRCODE = '42501'; END IF;`. Adicionalmente, verificar na `auth.users` que o usuário existe e não está banido (`banned_until IS NULL OR banned_until <= now()`).
4. **Proibição de escolher ou fornecer ID de outro usuário:** A assinatura `provision_user_company(_company_name text, _full_name text, _email text)` **não aceita** `_user_id` nem `_company_id`. O identificador do usuário vem exclusivamente de `auth.uid()`.
5. **Proteção contra escalada de privilégios (ACHADO CRÍTICO DO SCHEMA REAL):** Como `user_roles` possui `UNIQUE(user_id, role)` e `is_company_admin()` combina `profiles.company_id` com `has_role(auth.uid(), 'admin')`, se um operador comum (`role = 'user'`) ou com `can_classify = false` já vinculado a uma empresa chamar `provision_user_company()`, a RPC **NUNCA** pode inserir `'admin'` em `user_roles` nem sobrescrever `can_classify = true` em `financial_permissions`. Se já existir linha em `public.profiles` para `v_user_id` apontando para uma empresa válida, a RPC deve **apenas retornar** o `company_id` existente sem conceder novas permissões!
6. **Permissões de execução para `authenticated`:** `GRANT EXECUTE ON FUNCTION public.provision_user_company(text, text, text) TO authenticated;` (e opcionalmente `service_role` se usada apenas com JWT; se chamada sem JWT por `service_role`, `auth.uid()` será `NULL` e rejeitada — mantendo isolamento estrito).
7. **Revogação para `PUBLIC` e `anon`:** `REVOKE ALL ON FUNCTION public.provision_user_company(text, text, text) FROM PUBLIC, anon;`.
8. **Integridade entre `companies`, `profiles`, `user_roles` e `financial_permissions`:** Todas as 4 inserções ocorrem na mesma transação PostgreSQL; se qualquer uma falhar, o `ROLLBACK` automático desfaz `companies` sem deixar empresas órfãs.
9. **Idempotência:** Chamadas repetidas pelo mesmo usuário retornam o mesmo `company_id` existente sem criar nova empresa e sem duplicar linhas em `user_roles` (`ON CONFLICT (user_id, role) DO NOTHING`) ou `financial_permissions` (`ON CONFLICT (company_id, user_id) DO NOTHING`).
10. **Concorrência entre múltiplas instâncias:** O `pg_advisory_xact_lock` serializa chamadas simultâneas do mesmo `v_user_id` entre múltiplas lambdas/instâncias Vercel. A segunda instância aguarda o `COMMIT` da primeira, enxerga o `profile` já criado e retorna o mesmo `company_id` sem criar empresa excedente.
11. **Segurança de execução por usuários autenticados:** Limitar comprimento e sanitizar `_company_name` (`trim`, fallback `'Minha marmitaria'`, máx. 120 chars), `_full_name` (máx. 120 chars) e ignorar `_email` forjado preferindo o e-mail real de `auth.users.email`.
12. **Compatibilidade com RLS e políticas atuais:** Compatível 100% com `current_company_id()`, `is_company_admin()`, `financial_require_operator()` e todas as políticas das migrations `0000`–`0023`. Não altera nenhuma tabela nem política existente.
13. **Tratamento de rollback e falhas intermediárias:** Por executar em uma única transação atômica, qualquer erro (ex.: constraint, timeout, falta de espaço) dispara rollback integral — zero estado parcial.
14. **Compatibilidade com funções já existentes no projeto:** Alinha-se ao padrão de `update_company_prices` e `upsert_company_customer` (Migration 0021). Em `src/lib/company.server.ts`, `executeSetupCompany` poderá invocar `context.supabase.rpc("provision_user_company", ...)` como caminho primário após a migration ser autorizada e aplicada.

---

## 3. Análise de Riscos do `pg_advisory_xact_lock`

- **Colisões de hash:** Evitar `hashtext(text)` (32 bits, colisão provável com dezenas de milhares de usuários). Usar `pg_catalog.hashtextextended(v_user_id::text, 20260024)` (64 bits). Mesmo na hipótese remota de colisão de 64 bits entre dois usuários distintos no mesmo milissegundo, o lock apenas serializa brevemente as duas transações por alguns milissegundos — **sem corrupção de dados nem vazamento entre tenants**.
- **Escopo transacional (`_xact_`) vs sessão:** `pg_advisory_xact_lock` é liberado automaticamente no `COMMIT`/`ROLLBACK`, sendo **totalmente compatível com Supabase PgBouncer em modo Transaction Pooling (porta 6543)**, ao contrário de `pg_advisory_lock` de sessão.
- **Deadlock / tempo de espera:** Adquirir o lock como **primeira instrução** antes de qualquer `INSERT`/`UPDATE`, com `lock_timeout` razoável na sessão se necessário, evitando inversão de ordem de locks.

---

## 4. SQL Sugerido (PROPOSTA — NÃO CRIAR AINDA)

```sql
-- PROPOSTA TÉCNICA PARA FUTURA MIGRATION 0024 (NÃO APLICADA)
CREATE OR REPLACE FUNCTION public.provision_user_company(
  _company_name text DEFAULT NULL,
  _full_name text DEFAULT NULL,
  _email text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_auth_email text;
  v_banned_until timestamptz;
  v_existing_company_id uuid;
  v_company_id uuid;
  v_clean_company_name text;
  v_clean_full_name text;
BEGIN
  -- 1. Exigir sessão autenticada real via JWT
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Autenticação obrigatória para provisionar empresa.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Confirmar existência e ausência de banimento ativo em auth.users
  SELECT u.email, u.banned_until
    INTO v_auth_email, v_banned_until
  FROM auth.users u
  WHERE u.id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Usuário autenticado não encontrado.'
      USING ERRCODE = '42501';
  END IF;

  IF v_banned_until IS NOT NULL AND v_banned_until > pg_catalog.now() THEN
    RAISE EXCEPTION 'Conta suspensa ou banida.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Lock transacional por usuário (64-bit, compatível com PgBouncer Transaction Mode)
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_user_id::text, 20260024)
  );

  -- 4. Idempotência e proteção contra escalada de privilégios:
  --    Se o usuário JÁ possui perfil vinculado a empresa válida, retorna imediatamente
  --    sem conceder role admin nem sobrescrever financial_permissions.
  SELECT p.company_id
    INTO v_existing_company_id
  FROM public.profiles p
  INNER JOIN public.companies c ON c.id = p.company_id
  WHERE p.id = v_user_id;

  IF v_existing_company_id IS NOT NULL THEN
    RETURN v_existing_company_id;
  END IF;

  -- 5. Sanitização de entradas
  v_clean_company_name := pg_catalog.left(
    pg_catalog.btrim(COALESCE(_company_name, '')),
    120
  );
  IF v_clean_company_name = '' THEN
    v_clean_company_name := 'Minha marmitaria';
  END IF;

  v_clean_full_name := pg_catalog.left(
    pg_catalog.btrim(COALESCE(_full_name, '')),
    120
  );
  IF v_clean_full_name = '' THEN
    v_clean_full_name := COALESCE(v_auth_email, 'Responsável');
  END IF;

  -- 6. Criação atômica da empresa, perfil, papel admin do fundador e permissão financeira
  INSERT INTO public.companies (name)
  VALUES (v_clean_company_name)
  RETURNING id INTO v_company_id;

  INSERT INTO public.profiles (id, company_id, full_name, email)
  VALUES (
    v_user_id,
    v_company_id,
    v_clean_full_name,
    COALESCE(v_auth_email, NULLIF(pg_catalog.btrim(COALESCE(_email, '')), ''))
  );

  INSERT INTO public.user_roles (user_id, role)
  VALUES (v_user_id, 'admin'::public.app_role)
  ON CONFLICT (user_id, role) DO NOTHING;

  INSERT INTO public.financial_permissions (company_id, user_id, can_classify)
  VALUES (v_company_id, v_user_id, true)
  ON CONFLICT (company_id, user_id) DO NOTHING;

  RETURN v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.provision_user_company(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provision_user_company(text, text, text) TO authenticated;
```

---

## 5. Estratégia de Rollback, Testes Necessários e Autorização

- **Rollback seguro:** Como a migration adiciona apenas uma função isolada sem alterar tabelas/colunas/políticas, o rollback é imediato: `DROP FUNCTION IF EXISTS public.provision_user_company(text, text, text);` e retorno do `company.server.ts` para o fluxo atual da Missão 11.3.
- **Testes obrigatórios em PostgreSQL de Staging após criação:**
  1. `anon` tentando chamar `provision_user_company` -> negado (`42501`).
  2. Usuário banido (`banned_until > now()`) -> negado (`42501`).
  3. 10 chamadas paralelas (`Promise.all`) para o mesmo usuário novo -> exatamente 1 `company`, 1 `profile`, 1 `user_role ('admin')`, 1 `financial_permission (can_classify=true)`, zero empresas órfãs.
  4. Operador não-admin (`role = 'user'`, `can_classify = false`) já vinculado a Empresa A chama `provision_user_company` -> retorna `company_id` da Empresa A **sem** ganhar role `'admin'` e **sem** alterar `can_classify` para `true`.
  5. Dois usuários distintos simultâneos -> 2 empresas distintas, isolamento RLS intacto.
- **Autorização necessária antes de criar:** Aprovação explícita do responsável pelo projeto para: (1) criar `drizzle/migrations/0024_atomic_company_provisioning_rpc.sql`, (2) registrar entrada `idx: 24` em `drizzle/migrations/meta/_journal.json`, (3) integrar chamada em `src/lib/company.server.ts` e (4) aplicar exclusivamente no Supabase de **staging** antes de qualquer promoção.
