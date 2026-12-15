import { verifyBuiltFrontendBundleContent } from "./frontend-config-diagnostics";
import { describe, expect, it, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeSetupCompany } from "./company.server";
import { getFrontendSupabaseConfigStatus } from "@/integrations/supabase/client";
import {
  extractBearerTokenFromHeaders,
  verifyRemoteSupabaseSession,
} from "@/integrations/supabase/auth-middleware";
import {
  handleHealthRequest,
  probeSupabaseAuthHealth,
  resetPublicHealthCacheForTest,
} from "@/routes/api/public/health";
import { sanitizeDiagnosticMessage } from "./auth-diagnostics";

/**
 * Banco em memória fiel às tabelas de provisionamento (companies, profiles, user_roles, financial_permissions)
 * com injeção controlada de falhas por operação PostgreSQL para comprovar AF-01.
 */
function createProvisioningDbMock(options?: {
  failOnceOn?: string;
  initialProfiles?: Array<{ id: string; company_id: string | null; full_name?: string; email?: string | null }>;
  initialCompanies?: Array<{ id: string; name: string }>;
  initialRoles?: Array<{ user_id: string; role: string }>;
  initialPerms?: Array<{ company_id: string; user_id: string; can_classify: boolean }>;
}) {
  const companies = new Map<string, { id: string; name: string }>();
  const profiles = new Map<string, { id: string; company_id: string | null; full_name?: string; email?: string | null }>();
  const roles: Array<{ user_id: string; role: string }> = [...(options?.initialRoles ?? [])];
  const perms = new Map<string, { company_id: string; user_id: string; can_classify: boolean }>();

  for (const c of options?.initialCompanies ?? []) companies.set(c.id, { ...c });
  for (const p of options?.initialProfiles ?? []) profiles.set(p.id, { ...p });
  for (const fp of options?.initialPerms ?? []) perms.set(`${fp.company_id}:${fp.user_id}`, { ...fp });

  let failOnceKey = options?.failOnceOn ?? null;
  let companySeq = 0;

  function consumeFailure(opKey: string) {
    if (failOnceKey === opKey) {
      failOnceKey = null;
      return { code: "08006", message: `Simulated PostgreSQL failure on ${opKey}` };
    }
    return null;
  }

  const supabaseAdmin = {
    from: (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => {
                const err = consumeFailure("profiles.select");
                if (err) return { data: null, error: err };
                return { data: profiles.get(val) ?? null, error: null };
              },
            }),
          }),
          insert: async (row: { id: string; company_id: string; full_name?: string; email?: string | null }) => {
            const err = consumeFailure("profiles.insert");
            if (err) return { error: err };
            if (profiles.has(row.id)) return { error: { code: "23505", message: "duplicate profile" } };
            profiles.set(row.id, { ...row });
            return { error: null };
          },
          update: (patch: { company_id: string }) => ({
            eq: async (_col: string, val: string) => {
              const err = consumeFailure("profiles.update");
              if (err) return { error: err };
              const cur = profiles.get(val);
              if (cur) profiles.set(val, { ...cur, ...patch });
              return { error: null };
            },
          }),
        };
      }

      if (table === "companies") {
        return {
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => {
                const err = consumeFailure("companies.select");
                if (err) return { data: null, error: err };
                return { data: companies.get(val) ?? null, error: null };
              },
            }),
          }),
          insert: (row: { name: string }) => ({
            select: () => ({
              single: async () => {
                const err = consumeFailure("companies.insert");
                if (err) return { data: null, error: err };
                companySeq++;
                const id = `comp-m11-${companySeq}`;
                companies.set(id, { id, name: row.name });
                return { data: { id }, error: null };
              },
            }),
          }),
          delete: () => ({
            eq: async (_col: string, val: string) => {
              companies.delete(val);
              return { error: null };
            },
          }),
        };
      }

      if (table === "user_roles") {
        return {
          select: () => ({
            eq: (_c1: string, uid: string) => ({
              eq: (_c2: string, roleName: string) => ({
                maybeSingle: async () => {
                  const err = consumeFailure("user_roles.select");
                  if (err) return { data: null, error: err };
                  const found = roles.find((r) => r.user_id === uid && r.role === roleName) ?? null;
                  return { data: found, error: null };
                },
              }),
            }),
          }),
          insert: async (row: { user_id: string; role: string }) => {
            const err = consumeFailure("user_roles.insert");
            if (err) return { error: err };
            if (roles.some((r) => r.user_id === row.user_id && r.role === row.role)) {
              return { error: { code: "23505", message: "duplicate role" } };
            }
            roles.push({ ...row });
            return { error: null };
          },
        };
      }

      if (table === "financial_permissions") {
        return {
          select: () => ({
            eq: (_c1: string, cid: string) => ({
              eq: (_c2: string, uid: string) => ({
                maybeSingle: async () => {
                  const err = consumeFailure("financial_permissions.select");
                  if (err) return { data: null, error: err };
                  return { data: perms.get(`${cid}:${uid}`) ?? null, error: null };
                },
              }),
            }),
          }),
          upsert: async (row: { company_id: string; user_id: string; can_classify: boolean }) => {
            const err = consumeFailure("financial_permissions.upsert");
            if (err) return { error: err };
            perms.set(`${row.company_id}:${row.user_id}`, { ...row });
            return { error: null };
          },
        };
      }

      if (table === "customers" || table === "orders") {
        return {
          select: () => ({
            eq: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
  } as never;

  return { supabaseAdmin, companies, profiles, roles, perms };
}

function makeValidAuthSupabase(userId: string) {
  return {
    auth: {
      getUser: async () => ({
        data: { user: { id: userId, email: `${userId}@marmita.test`, user_metadata: {} } },
        error: null,
      }),
    },
  } as never;
}

describe("AF-01 — Provisionamento idempotente e reparável da marmitaria (executeSetupCompany)", () => {
  it("01. Usuário novo cria empresa, perfil, role admin e permissão financeira sem duplicar", async () => {
    const db = createProvisioningDbMock();
    const res = await executeSetupCompany(
      { supabase: makeValidAuthSupabase("u-new"), userId: "u-new", token: "a.b.c" },
      { companyName: "Marmita Nova", fullName: "Carlos" },
      { supabaseAdmin: db.supabaseAdmin },
    );
    expect(res.companyId).toBe("comp-m11-1");
    expect(db.companies.size).toBe(1);
    expect(db.profiles.size).toBe(1);
    expect(db.roles.length).toBe(1);
    expect(db.perms.size).toBe(1);
  });

  it("02. Usuário com perfil existente e empresa ausente (órfão) cria empresa e repara vínculo sem duplicar perfil", async () => {
    const db = createProvisioningDbMock({
      initialProfiles: [{ id: "u-orphan", company_id: "comp-deleted-999", full_name: "Maria" }],
    });
    const res = await executeSetupCompany(
      { supabase: makeValidAuthSupabase("u-orphan"), userId: "u-orphan", token: "a.b.c" },
      { companyName: "Marmita Recuperada", fullName: "Maria" },
      { supabaseAdmin: db.supabaseAdmin },
    );
    expect(res.companyId).toBe("comp-m11-1");
    expect(db.profiles.get("u-orphan")?.company_id).toBe("comp-m11-1");
    expect(db.profiles.size).toBe(1);
    expect(db.roles.length).toBe(1);
    expect(db.perms.size).toBe(1);
  });

  it("03. Usuário com empresa existente e função administrativa ausente repara apenas user_roles", async () => {
    const db = createProvisioningDbMock({
      initialCompanies: [{ id: "comp-ex-1", name: "Marmita Existente" }],
      initialProfiles: [{ id: "u-norole", company_id: "comp-ex-1" }],
      initialPerms: [{ company_id: "comp-ex-1", user_id: "u-norole", can_classify: true }],
    });
    const res = await executeSetupCompany(
      { supabase: makeValidAuthSupabase("u-norole"), userId: "u-norole", token: "a.b.c" },
      { companyName: "Nome Ignorado", fullName: "Ana" },
      { supabaseAdmin: db.supabaseAdmin },
    );
    expect(res.companyId).toBe("comp-ex-1");
    expect(db.companies.size).toBe(1);
    expect(db.companies.get("comp-ex-1")?.name).toBe("Marmita Existente");
    expect(db.roles.length).toBe(1);
    expect(db.perms.size).toBe(1);
  });

  it("04. Usuário com permissões financeiras ausentes repara apenas financial_permissions sem duplicar empresa/role", async () => {
    const db = createProvisioningDbMock({
      initialCompanies: [{ id: "comp-ex-2", name: "Marmita Sem Perm" }],
      initialProfiles: [{ id: "u-noperm", company_id: "comp-ex-2" }],
      initialRoles: [{ user_id: "u-noperm", role: "admin" }],
    });
    const res = await executeSetupCompany(
      { supabase: makeValidAuthSupabase("u-noperm"), userId: "u-noperm", token: "a.b.c" },
      { companyName: "Outro Nome", fullName: "Pedro" },
      { supabaseAdmin: db.supabaseAdmin },
    );
    expect(res.companyId).toBe("comp-ex-2");
    expect(db.companies.size).toBe(1);
    expect(db.roles.length).toBe(1);
    expect(db.perms.get("comp-ex-2:u-noperm")?.can_classify).toBe(true);
  });

  it("05 & 06. Usuário completamente provisionado + duas chamadas consecutivas não sobrescrevem dados nem duplicam registros", async () => {
    const db = createProvisioningDbMock({
      initialCompanies: [{ id: "comp-full", name: "Original" }],
      initialProfiles: [{ id: "u-full", company_id: "comp-full" }],
      initialRoles: [{ user_id: "u-full", role: "admin" }],
      initialPerms: [{ company_id: "comp-full", user_id: "u-full", can_classify: false }],
    });
    const ctx = { supabase: makeValidAuthSupabase("u-full"), userId: "u-full", token: "a.b.c" };
    const r1 = await executeSetupCompany(ctx, { companyName: "Novo", fullName: "A" }, { supabaseAdmin: db.supabaseAdmin });
    const r2 = await executeSetupCompany(ctx, { companyName: "Novo", fullName: "A" }, { supabaseAdmin: db.supabaseAdmin });
    expect(r1.companyId).toBe("comp-full");
    expect(r2.companyId).toBe("comp-full");
    expect(db.companies.size).toBe(1);
    expect(db.companies.get("comp-full")?.name).toBe("Original");
    // Não sobrescreve can_classify legítimo já existente
    expect(db.perms.get("comp-full:u-full")?.can_classify).toBe(false);
    expect(db.roles.length).toBe(1);
  });

  it("07 & 08. Falha simulada em cada operação PostgreSQL seguida de nova tentativa repara completamente sem duplicação", async () => {
    const failureOps = [
      "profiles.select",
      "companies.insert",
      "profiles.insert",
      "user_roles.insert",
      "financial_permissions.upsert",
    ];
    for (const op of failureOps) {
      const uid = `u-recover-${op}`;
      const db = createProvisioningDbMock({ failOnceOn: op });
      const ctx = { supabase: makeValidAuthSupabase(uid), userId: uid, token: "a.b.c" };

      await expect(
        executeSetupCompany(ctx, { companyName: "Marmita Retry", fullName: "Teste" }, { supabaseAdmin: db.supabaseAdmin }),
      ).rejects.toThrow(/POSTGRES_ERROR/);

      const recovered = await executeSetupCompany(
        ctx,
        { companyName: "Marmita Retry", fullName: "Teste" },
        { supabaseAdmin: db.supabaseAdmin },
      );
      expect(recovered.companyId).toBe(db.profiles.get(uid)?.company_id);
      expect(db.companies.size).toBe(1);
      expect(db.profiles.size).toBe(1);
      expect(db.roles.length).toBe(1);
      expect(db.perms.size).toBe(1);
    }
  });

  it("09. Tentativa de assumir empresa de outro usuário via payload malicioso (companyId/userId) é bloqueada", async () => {
    const db = createProvisioningDbMock({
      initialCompanies: [{ id: "comp-victim", name: "Empresa Vítima" }],
    });
    const ctx = { supabase: makeValidAuthSupabase("u-attacker"), userId: "u-attacker", token: "a.b.c" };

    await expect(
      executeSetupCompany(
        ctx,
        { companyName: "Hack", fullName: "Attacker", companyId: "comp-victim" } as never,
        { supabaseAdmin: db.supabaseAdmin },
      ),
    ).rejects.toThrow(/Acesso negado/);
  });
});

describe("AF-02 — Controle de execução estrito de scripts/bootstrap-lockfile-and-validate.sh", () => {
  const realScriptPath = path.resolve(process.cwd(), "scripts/bootstrap-lockfile-and-validate.sh");

  function runScriptWithFakeEnv(config: {
    nodeVersion?: string;
    hideNpm?: boolean;
    failStep?: "lockfile" | "ci" | "typecheck" | "test" | "build" | "none";
  }): { exitCode: number; output: string } {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".af02-test-"));
    try {
      const fakeBin = path.join(tmpDir, "bin");
      const projDir = path.join(tmpDir, "proj");
      const scriptsDir = path.join(projDir, "scripts");
      const testsDir = path.join(projDir, "tests");
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.mkdirSync(testsDir, { recursive: true });

      fs.copyFileSync(realScriptPath, path.join(scriptsDir, "bootstrap-lockfile-and-validate.sh"));
      fs.copyFileSync(path.join(path.dirname(realScriptPath), "check-node-version.cjs"), path.join(scriptsDir, "check-node-version.cjs"));
      fs.chmodSync(path.join(scriptsDir, "bootstrap-lockfile-and-validate.sh"), 0o755);
      fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "marmita-connect" }));
      fs.writeFileSync(path.join(testsDir, "verify-missao07-af01-af11.mjs"), "console.log('OK');\n");

      const nodeVer = config.nodeVersion ?? "v22.14.0";
      const realNode = process.execPath;
      // Simula apenas a saída da CLI. O validador roda no Node real.
      fs.writeFileSync(
        path.join(fakeBin, "node"),
        `#!/bin/bash
if [ "$1" = "-v" ]; then echo "${nodeVer}"; exit 0; fi
exec "${realNode}" "$@"
`,
        { mode: 0o755 },
      );

      if (!config.hideNpm) {
        const failStep = config.failStep ?? "none";
        fs.writeFileSync(
          path.join(fakeBin, "npm"),
          `#!/bin/bash
if [ "\${1:-}" = "-v" ]; then echo "10.9.2"; exit 0; fi
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "--package-lock-only" ]; then
  if [ "${failStep}" = "lockfile" ]; then echo "npm ERR! EAI_AGAIN"; exit 1; fi
  echo '{"name":"marmita-connect","lockfileVersion":3,"packages":{"":{}}}' > package-lock.json
  exit 0
fi
if [ "\${1:-}" = "ci" ]; then
  if [ "${failStep}" = "ci" ]; then echo "npm ERR! ci failed"; exit 2; fi
  exit 0
fi
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "typecheck" ]; then
  if [ "${failStep}" = "typecheck" ]; then echo "TS2322 error"; exit 3; fi
  exit 0
fi
if [ "\${1:-}" = "test" ]; then
  if [ "${failStep}" = "test" ]; then echo "Vitest failed"; exit 4; fi
  exit 0
fi
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "build" ]; then
  if [ "${failStep}" = "build" ]; then echo "Vite build failed"; exit 5; fi
  mkdir -p .output/server .output/public
  echo "export default {};" > .output/server/index.mjs
  exit 0
fi
exit 0
`,
          { mode: 0o755 },
        );
      }

      const envPath = config.hideNpm ? `${fakeBin}:/usr/bin:/bin` : `${fakeBin}:/usr/bin:/bin`;
      // When hideNpm is true, shadow /usr/bin/npm by creating a restricted PATH with only needed coreutils
      let finalPath = envPath;
      if (config.hideNpm) {
        const safeBin = path.join(tmpDir, "safe-bin");
        fs.mkdirSync(safeBin, { recursive: true });
        for (const util of ["bash", "cat", "cp", "date", "dirname", "grep", "mkdir", "sha256sum", "awk"]) {
          const target = ["/usr/bin/" + util, "/bin/" + util].find((p) => fs.existsSync(p));
          if (target) fs.symlinkSync(target, path.join(safeBin, util));
        }
        finalPath = `${fakeBin}:${safeBin}`;
      }

      try {
        const out = execFileSync("/bin/bash", [path.join(scriptsDir, "bootstrap-lockfile-and-validate.sh")], {
          cwd: projDir,
          env: {
            PATH: finalPath,
            BOOTSTRAP_ARTIFACT_DIR: path.join(tmpDir, "artifacts"),
          },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { exitCode: 0, output: out };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return {
          exitCode: e.status ?? 1,
          output: `${e.stdout ?? ""}\n${e.stderr ?? ""}`,
        };
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it.each(["v18.20.4", "v22.11.1", "v22.12.0-rc.1"])(
    "01. Bloqueia Node %s antes de executar npm",
    (nodeVersion) => {
      const res = runScriptWithFakeEnv({ nodeVersion, hideNpm: true });
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("Exigido Node.js >= 22.12.0");
      expect(res.output).toContain(nodeVersion.slice(1));
    },
  );

  it.each(["v22.12.0", "v24.0.0"])("Aceita Node %s e avança até a etapa do npm", (nodeVersion) => {
    const res = runScriptWithFakeEnv({ nodeVersion, hideNpm: true });
    expect(res.exitCode).toBe(127);
    expect(res.output).toContain("Binário 'npm' não encontrado");
  });

  it("02. Bloqueia quando npm está indisponível com exit code 127", () => {
    const res = runScriptWithFakeEnv({ hideNpm: true });
    expect(res.exitCode).toBe(127);
    expect(res.output).toContain("npm");
  });

  it("03 a 07. Interrompe imediatamente e preserva exit code em falhas de lockfile, npm ci, typecheck, test e build", () => {
    expect(runScriptWithFakeEnv({ failStep: "lockfile" }).exitCode).toBe(1);
    expect(runScriptWithFakeEnv({ failStep: "ci" }).exitCode).toBe(2);
    expect(runScriptWithFakeEnv({ failStep: "typecheck" }).exitCode).toBe(3);
    expect(runScriptWithFakeEnv({ failStep: "test" }).exitCode).toBe(4);
    expect(runScriptWithFakeEnv({ failStep: "build" }).exitCode).toBe(5);
  });

  it("08. Execução completa bem-sucedida retorna exit code 0 e gera relatório", () => {
    const res = runScriptWithFakeEnv({ failStep: "none" });
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("TODAS AS ETAPAS CONCLUÍDAS COM EXIT CODE 0");
  });
});

describe("AF-03 & AF-04 — Health Check com frontendConfig real e estados explícitos do Supabase Auth", () => {
  const VALID_URL = "https://proj-real.supabase.co";
  const VALID_ANON = "sb_publishable_valid_anon_key_1234567890123456";
  const VALID_SECRET = "sb_secret_valid_service_role_key_1234567890123456";
  const CRON_TOKEN = "a9F3kL8pQ2wX7vN4mB6cR1tY5zJ0hD8eG4uS2iO9";

  const okFetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  const okAdmin = {
    from: () => ({
      select: () => ({
        limit: async () => ({ data: [{ id: "c1" }], error: null }),
      }),
    }),
  };

  let savedEnv: Record<string, string | undefined>;
  beforeEach(() => {
    resetPublicHealthCacheForTest();
    savedEnv = {
      SUPABASE_URL: process.env["SUPABASE_URL"],
      SUPABASE_ANON_KEY: process.env["SUPABASE_ANON_KEY"],
      SUPABASE_SERVICE_ROLE_KEY: process.env["SUPABASE_SERVICE_ROLE_KEY"],
      CRON_SECRET: process.env["CRON_SECRET"],
    };
  });

  function restoreEnv() {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  it("AF-03: detecta URL pública ausente, chave pública ausente, URL inválida, placeholder e configuração pública válida", () => {
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: "", viteSupabaseAnonKey: VALID_ANON }).status).toBe("misconfigured");
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: "" }).status).toBe("misconfigured");
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: "url-invalida", viteSupabaseAnonKey: VALID_ANON }).status).toBe("misconfigured");
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: "https://SEU_PROJETO.supabase.co", viteSupabaseAnonKey: VALID_ANON }).status).toBe("misconfigured");
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_SECRET }).status).toBe("misconfigured");
    expect(getFrontendSupabaseConfigStatus({ viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_ANON }).status).toBe("ok");
  });

  it("AF-03: servidor válido com frontend inválido retorna frontendConfig='misconfigured' e HTTP 503 sem vazar segredos", async () => {
    try {
      process.env["SUPABASE_URL"] = VALID_URL;
      process.env["SUPABASE_ANON_KEY"] = VALID_ANON;
      process.env["SUPABASE_SERVICE_ROLE_KEY"] = VALID_SECRET;
      process.env["CRON_SECRET"] = CRON_TOKEN;

      const res = await handleHealthRequest(
        new Request("https://marmita.test/api/public/health"),
        {
          fetchImpl: okFetch,
          supabaseAdminOverride: okAdmin,
          frontendConfigOverride: { viteSupabaseUrl: "", viteSupabaseAnonKey: "" },
        },
      );
      expect(res.status).toBe(503);
      const raw = await res.text();
      expect(raw).not.toContain(VALID_SECRET);
      expect(raw).not.toContain(VALID_ANON);
      expect(raw).not.toContain("configDiagnostics");
      const json = JSON.parse(raw) as { checks: Record<string, string> };
      expect(json.checks["server"]).toBe("ok");
      expect(json.checks["supabaseConfig"]).toBe("ok");
      expect(json.checks["frontendConfig"]).toBe("misconfigured");
      expect(json.checks["postgresql"]).toBe("ok");
      expect(json.checks["supabaseAuth"]).toBe("ok");
    } finally {
      restoreEnv();
    }
  });

  it("AF-03: frontend válido com PostgreSQL indisponível e service_role ausente", async () => {
    try {
      process.env["SUPABASE_URL"] = VALID_URL;
      process.env["SUPABASE_ANON_KEY"] = VALID_ANON;
      process.env["SUPABASE_SERVICE_ROLE_KEY"] = VALID_SECRET;

      const failingAdmin = {
        from: () => ({
          select: () => ({
            limit: async () => ({ data: null, error: { code: "08006", message: "db down" } }),
          }),
        }),
      };

      const resPgDown = await handleHealthRequest(
        new Request("https://marmita.test/api/public/health"),
        {
          fetchImpl: okFetch,
          supabaseAdminOverride: failingAdmin,
          bundleInspectionOverride: verifyBuiltFrontendBundleContent([{name:"assets/app.js",content:VALID_URL+" "+VALID_ANON}],{publicUrl:VALID_URL,publicAnonKey:VALID_ANON}),
          frontendConfigOverride: { viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_ANON },
        },
      );
      expect(resPgDown.status).toBe(503);
      const jPgDown = (await resPgDown.json()) as { checks: Record<string, string> };
      expect(jPgDown.checks["frontendConfig"]).toBe("ok");
      expect(jPgDown.checks["postgresql"]).toBe("down");

      resetPublicHealthCacheForTest();
      delete process.env["SUPABASE_SERVICE_ROLE_KEY"];
      const resNoSrv = await handleHealthRequest(
        new Request("https://marmita.test/api/public/health"),
        {
          fetchImpl: okFetch,
          bundleInspectionOverride: verifyBuiltFrontendBundleContent([{name:"assets/app.js",content:VALID_URL+" "+VALID_ANON}],{publicUrl:VALID_URL,publicAnonKey:VALID_ANON}),
          frontendConfigOverride: { viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_ANON },
        },
      );
      expect(resNoSrv.status).toBe(503);
      const jNoSrv = (await resNoSrv.json()) as { checks: Record<string, string> };
      expect(jNoSrv.checks["supabaseConfig"]).toBe("misconfigured");
    } finally {
      restoreEnv();
    }
  });

  it("AF-04: probeSupabaseAuthHealth diferencia SUPABASE_AUTH_REACHABLE, SUPABASE_AUTH_UNREACHABLE e SUPABASE_AUTH_INVALID_CONFIG (401/403/chave inválida)", async () => {
    const ok = await probeSupabaseAuthHealth(VALID_URL, VALID_ANON, okFetch);
    expect(ok.state).toBe("SUPABASE_AUTH_REACHABLE");
    expect(ok.ok).toBe(true);

    const netErr = await probeSupabaseAuthHealth(VALID_URL, VALID_ANON, (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);
    expect(netErr.state).toBe("SUPABASE_AUTH_UNREACHABLE");
    expect(netErr.ok).toBe(false);

    const badKeyLocal = await probeSupabaseAuthHealth(VALID_URL, "chave-curta-invalida", okFetch);
    expect(badKeyLocal.state).toBe("SUPABASE_AUTH_INVALID_CONFIG");

    const http401 = await probeSupabaseAuthHealth(
      VALID_URL,
      VALID_ANON,
      (async (url: string) =>
        url.includes("/settings")
          ? new Response("Unauthorized", { status: 401 })
          : new Response("{}", { status: 200 })) as unknown as typeof fetch,
    );
    expect(http401.state).toBe("SUPABASE_AUTH_INVALID_CONFIG");
    expect(http401.httpStatus).toBe(401);

    const http403 = await probeSupabaseAuthHealth(
      VALID_URL,
      VALID_ANON,
      (async () => new Response("Forbidden", { status: 403 })) as unknown as typeof fetch,
    );
    expect(http403.state).toBe("SUPABASE_AUTH_INVALID_CONFIG");
    expect(http403.httpStatus).toBe(403);
  });

  it("AF-04: verifyRemoteSupabaseSession e extractBearerTokenFromHeaders diferenciam TOKEN_MISSING, TOKEN_INVALID, TOKEN_EXPIRED, USER_BANNED e sanitização de logs", async () => {
    expect(() => extractBearerTokenFromHeaders(new Headers())).toThrow(/TOKEN_MISSING/);
    expect(() => extractBearerTokenFromHeaders(new Headers({ authorization: "Bearer bad" }))).toThrow(/TOKEN_INVALID/);

    await expect(
      verifyRemoteSupabaseSession(
        {
          auth: {
            getUser: async () => ({
              data: { user: null },
              error: { status: 401, code: "jwt_expired", message: "JWT expired" },
            }),
          },
        } as never,
        "u-1",
        "a.b.c",
      ),
    ).rejects.toThrow(/TOKEN_EXPIRED/);

    await expect(
      verifyRemoteSupabaseSession(
        {
          auth: {
            getUser: async () => ({
              data: {
                user: {
                  id: "u-1",
                  email: "ban@marmita.test",
                  banned_until: new Date(Date.now() + 86_400_000).toISOString(),
                },
              },
              error: null,
            }),
          },
        } as never,
        "u-1",
        "a.b.c",
      ),
    ).rejects.toThrow(/USER_BANNED/);

    await expect(
      verifyRemoteSupabaseSession(
        {
          auth: {
            getUser: async () => ({
              data: { user: null },
              error: { status: 403, code: "user_banned", message: "User is banned" },
            }),
          },
        } as never,
        "u-1",
        "a.b.c",
      ),
    ).rejects.toThrow(/USER_BANNED/);

    const sanitized = sanitizeDiagnosticMessage(`Bearer ${VALID_SECRET} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk123456`);
    expect(sanitized).not.toContain(VALID_SECRET);
    expect(sanitized).not.toContain("eyJhbGci");
  });
});
