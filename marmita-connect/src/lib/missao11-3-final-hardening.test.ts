import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { verifyBuiltFrontendBundleContent } from "./frontend-config-diagnostics";
import { inspectBuiltFrontendBundleFromDisk } from "./frontend-bundle-inspector.server";
import { handleHealthRequest, resetPublicHealthCacheForTest } from "../routes/api/public/health";
import {
  MIN_CRON_SECRET_BYTES,
  authenticateCronRequest,
  isStrongCronSecret,
} from "./operational-alerts.server";
import { executeSetupCompany, safeCleanupLosingCompany } from "./company.server";

const VALID_URL = "https://proj-m113.supabase.co";
const VALID_ANON = "sb_publishable_m113_valid_public_key_9876543210";
const VALID_SERVICE_KEY = "sb_secret_m113_never_expose_in_client_bundle_999999";

function makeTempWorkspaceDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.cwd(), `.tmp-${prefix}-`));
}

describe("AF-11.4 — Verificação Recursiva Real do Bundle Público, Build/CI e /api/public/health", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    resetPublicHealthCacheForTest();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("1. missing_bundle: diretório de build ausente nunca é tratado como sucesso", () => {
    const tmp = makeTempWorkspaceDir("af114-missing");
    createdDirs.push(tmp);

    const res = inspectBuiltFrontendBundleFromDisk({
      rootDir: tmp,
      env: { VITE_SUPABASE_URL: VALID_URL, VITE_SUPABASE_ANON_KEY: VALID_ANON },
    });
    expect(res.bundleStatus).toBe("missing_bundle");
    expect(res.filesScanned).toBe(0);
    expect(res.hasEntryAssets).toBe(false);
  });

  it("2. incomplete_bundle: diretório existe sem assets JS/HTML retorna incomplete_bundle", () => {
    const tmp = makeTempWorkspaceDir("af114-incomplete");
    createdDirs.push(tmp);
    fs.mkdirSync(path.join(tmp, ".output/public/assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".output/public/assets/styles.css"), "body { color: #111; }");

    const res = inspectBuiltFrontendBundleFromDisk({
      rootDir: tmp,
      env: { VITE_SUPABASE_URL: VALID_URL, VITE_SUPABASE_ANON_KEY: VALID_ANON },
    });
    expect(res.bundleStatus).toBe("incomplete_bundle");
    expect(res.hasEntryAssets).toBe(false);
  });

  it("3. missing_public_config: bundle com JS/HTML mas sem URL/chave pública esperada falha", () => {
    const tmp = makeTempWorkspaceDir("af114-noconfig");
    createdDirs.push(tmp);
    fs.mkdirSync(path.join(tmp, ".output/public/assets/chunks"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".output/public/assets/chunks/index.js"),
      "export const app = 'marmita-connect';",
    );

    const res = inspectBuiltFrontendBundleFromDisk({
      rootDir: tmp,
      env: { VITE_SUPABASE_URL: VALID_URL, VITE_SUPABASE_ANON_KEY: VALID_ANON },
    });
    expect(res.bundleStatus).toBe("missing_public_config");
    expect(res.publicUrlFound).toBe(false);
    expect(res.publicAnonKeyFound).toBe(false);
  });

  it("4. verified: varredura recursiva em subdiretórios aninhados (.vercel/output/static) comprova config pública", () => {
    const tmp = makeTempWorkspaceDir("af114-verified");
    createdDirs.push(tmp);
    fs.mkdirSync(path.join(tmp, ".vercel/output/static/_build/assets/nested"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".vercel/output/static/_build/assets/nested/client.mjs"),
      `const cfg = { url: "${VALID_URL}", key: "${VALID_ANON}" };`,
    );

    const res = inspectBuiltFrontendBundleFromDisk({
      rootDir: tmp,
      env: {
        VITE_SUPABASE_URL: VALID_URL,
        VITE_SUPABASE_ANON_KEY: VALID_ANON,
        SUPABASE_SERVICE_ROLE_KEY: VALID_SERVICE_KEY,
      },
    });
    expect(res.bundleStatus).toBe("verified");
    expect(res.bundleDirectory).toBe(".vercel/output/static");
    expect(res.publicUrlFound).toBe(true);
    expect(res.publicAnonKeyFound).toBe(true);
    expect(res.secretsLeaked).toBe(false);
  });

  it("5. secret_leaked: detecta vazamento de segredo server-side sem jamais imprimir o valor do segredo", () => {
    const res1 = verifyBuiltFrontendBundleContent(
      [{ name: "assets/chunk.js", content: `const a="${VALID_URL}"; const b="${VALID_ANON}"; const c="${VALID_SERVICE_KEY}";` }],
      {
        directoryExists: true,
        publicUrl: VALID_URL,
        publicAnonKey: VALID_ANON,
        forbiddenSecrets: [VALID_SERVICE_KEY],
      },
    );
    expect(res1.bundleStatus).toBe("secret_leaked");
    expect(res1.secretsLeaked).toBe(true);
    expect(JSON.stringify(res1)).not.toContain(VALID_SERVICE_KEY);

    const res2 = verifyBuiltFrontendBundleContent(
      [{ name: "assets/chunk.js", content: `const x = process.env.SUPABASE_SERVICE_ROLE_KEY;` }],
      { directoryExists: true, publicUrl: VALID_URL, publicAnonKey: VALID_ANON },
    );
    expect(res2.bundleStatus).toBe("secret_leaked");
    expect(res2.leakedIndicators).toContain("SUPABASE_SERVICE_ROLE_KEY");
  });

  it("6. falsos positivos: textos comuns de UI contendo 'secret' ou 'token' NÃO disparam secret_leaked", () => {
    const res = verifyBuiltFrontendBundleContent(
      [
        {
          name: "assets/ui.js",
          content: `const labels = { title: "Receita secret da casa", err: "token expirado", url: "${VALID_URL}", key: "${VALID_ANON}" };`,
        },
      ],
      {
        directoryExists: true,
        publicUrl: VALID_URL,
        publicAnonKey: VALID_ANON,
        forbiddenSecrets: [VALID_SERVICE_KEY],
      },
    );
    expect(res.bundleStatus).toBe("verified");
    expect(res.secretsLeaked).toBe(false);
  });

  it("7. integração real: /api/public/health, CLI verify-frontend-bundle.mjs, package.json e CI", async () => {
    const tmpOk = makeTempWorkspaceDir("af114-cli-ok");
    const tmpMissing = makeTempWorkspaceDir("af114-cli-missing");
    createdDirs.push(tmpOk, tmpMissing);

    fs.mkdirSync(path.join(tmpOk, ".output/public/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpOk, ".output/public/assets/entry.js"),
      `window.__CFG={u:"${VALID_URL}",k:"${VALID_ANON}"};`,
    );

    const scriptPath = path.resolve(process.cwd(), "scripts/verify-frontend-bundle.mjs");
    const cliOut = execFileSync(process.execPath, [scriptPath], {
      cwd: tmpOk,
      env: {
        ...process.env,
        VITE_SUPABASE_URL: VALID_URL,
        VITE_SUPABASE_ANON_KEY: VALID_ANON,
        SUPABASE_SERVICE_ROLE_KEY: VALID_SERVICE_KEY,
      },
      encoding: "utf8",
    });
    expect(cliOut).toContain("bundleStatus=verified");
    expect(cliOut).not.toContain(VALID_SERVICE_KEY);

    let failedMissing = false;
    try {
      execFileSync(process.execPath, [scriptPath], {
        cwd: tmpMissing,
        env: { ...process.env, VITE_SUPABASE_URL: VALID_URL, VITE_SUPABASE_ANON_KEY: VALID_ANON },
        stdio: "pipe",
      });
    } catch {
      failedMissing = true;
    }
    expect(failedMissing).toBe(true);

    // Verifica /api/public/health com bundle ausente -> unverified + 503
    const prevEnv = {
      SUPABASE_URL: process.env["SUPABASE_URL"],
      SUPABASE_ANON_KEY: process.env["SUPABASE_ANON_KEY"],
      SUPABASE_SERVICE_ROLE_KEY: process.env["SUPABASE_SERVICE_ROLE_KEY"],
      CRON_SECRET: process.env["CRON_SECRET"],
    };
    const strongCron = randomBytes(32).toString("hex");
    process.env["SUPABASE_URL"] = VALID_URL;
    process.env["SUPABASE_ANON_KEY"] = VALID_ANON;
    process.env["SUPABASE_SERVICE_ROLE_KEY"] = VALID_SERVICE_KEY;
    process.env["CRON_SECRET"] = strongCron;

    try {
      const okFetch = (async () =>
        new Response(JSON.stringify({ external: { email: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      const okAdmin = {
        from: () => ({
          select: () => ({
            limit: async () => ({ data: [{ id: "c1" }], error: null }),
            is: () => ({ in: () => ({ limit: async () => ({ data: [], error: null }) }) }),
          }),
        }),
      };

      const resMissing = await handleHealthRequest(
        new Request("http://localhost/api/public/health", {
          headers: { authorization: `Bearer ${strongCron}` },
        }),
        {
          fetchImpl: okFetch,
          bundleRootDir: tmpMissing,
          frontendConfigOverride: { viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_ANON },
          supabaseAdminOverride: okAdmin,
        },
      );
      expect(resMissing.status).toBe(503);
      const bodyMissing = (await resMissing.json()) as Record<string, unknown>;
      expect(bodyMissing["bundleStatus"]).toBe("missing_bundle");
      expect((bodyMissing["checks"] as Record<string, unknown>)["frontendConfig"]).toBe("unverified");

      const resOk = await handleHealthRequest(
        new Request("http://localhost/api/public/health", {
          headers: { authorization: `Bearer ${strongCron}` },
        }),
        {
          fetchImpl: okFetch,
          bundleRootDir: tmpOk,
          frontendConfigOverride: { viteSupabaseUrl: VALID_URL, viteSupabaseAnonKey: VALID_ANON },
          supabaseAdminOverride: okAdmin,
        },
      );
      expect(resOk.status).toBe(200);
      const bodyOk = (await resOk.json()) as Record<string, unknown>;
      expect(bodyOk["bundleStatus"]).toBe("verified");
      expect((bodyOk["checks"] as Record<string, unknown>)["frontendConfig"]).toBe("ok");
      expect(JSON.stringify(bodyOk)).not.toContain(VALID_SERVICE_KEY);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Confirma integração em package.json, bootstrap script e CI workflow
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts["verify:bundle"]).toBe("node scripts/verify-frontend-bundle.mjs");
    const bootstrap = fs.readFileSync(
      path.resolve(process.cwd(), "scripts/bootstrap-lockfile-and-validate.sh"),
      "utf8",
    );
    expect(bootstrap).toContain("npm run verify:bundle");
    const ci = fs.readFileSync(
      path.resolve(process.cwd(), ".github/workflows/ci-environment-validation.yml"),
      "utf8",
    );
    expect(ci).toContain("npm run verify:bundle");
  });
});

describe("AF-11.5 — Validação Honesta e Rejeição de Segredos Fracos em CRON_SECRET", () => {
  it("1. rejeita valores ausentes, vazios, curtos (< 32 bytes) ou com espaços", () => {
    expect(MIN_CRON_SECRET_BYTES).toBe(32);
    expect(isStrongCronSecret(undefined)).toBe(false);
    expect(isStrongCronSecret("")).toBe(false);
    expect(isStrongCronSecret("   ")).toBe(false);
    expect(isStrongCronSecret("curto_1234567890abcdef")).toBe(false);
    expect(isStrongCronSecret(` ${randomBytes(32).toString("hex")}`)).toBe(false);
    expect(isStrongCronSecret(`${randomBytes(16).toString("hex")} ${randomBytes(16).toString("hex")}`)).toBe(false);
  });

  it("2. rejeita o valor de exemplo do .env.example e placeholders conhecidos", () => {
    expect(isStrongCronSecret("gere_um_segredo_aleatorio_de_32_bytes")).toBe(false);
    expect(isStrongCronSecret("changeme_super_long_secret_value_2026_abc")).toBe(false);
    expect(isStrongCronSecret("my_placeholder_cron_secret_value_12345678")).toBe(false);
    expect(isStrongCronSecret("test_secret_valor_longo_para_desenvolvimento")).toBe(false);
  });

  it("3. rejeita sequências previsíveis e padrões repetitivos mesmo com >= 32 bytes", () => {
    expect(isStrongCronSecret("0123456789abcdef0123456789abcdef01234567")).toBe(false);
    expect(isStrongCronSecret("qwertyuiopasdfghjklzxcvbnm1234567890")).toBe(false);
    expect(isStrongCronSecret("a".repeat(64))).toBe(false);
    expect(isStrongCronSecret("abcd".repeat(16))).toBe(false);
    expect(isStrongCronSecret("password_muito_longa_com_simbolos_!@#$%")).toBe(false);
  });

  it("4. aceita segredo gerado por CSPRNG (32 bytes hex) e autentica Bearer e x-cron-secret", () => {
    const csprngSecret = randomBytes(32).toString("hex");
    expect(isStrongCronSecret(csprngSecret)).toBe(true);

    const reqBearer = new Request("http://localhost/api/internal/cron", {
      headers: { authorization: `Bearer ${csprngSecret}` },
    });
    const reqHeader = new Request("http://localhost/api/internal/cron", {
      headers: { "x-cron-secret": csprngSecret },
    });
    const reqWrong = new Request("http://localhost/api/internal/cron", {
      headers: { authorization: `Bearer ${randomBytes(32).toString("hex")}` },
    });

    expect(authenticateCronRequest(reqBearer, { CRON_SECRET: csprngSecret })).toBe(true);
    expect(authenticateCronRequest(reqHeader, { CRON_SECRET: csprngSecret })).toBe(true);
    expect(authenticateCronRequest(reqWrong, { CRON_SECRET: csprngSecret })).toBe(false);
  });

  it("5. suporta rotação segura com CRON_SECRET_PREVIOUS e ignora PREVIOUS fraco", () => {
    const current = randomBytes(32).toString("hex");
    const previous = randomBytes(32).toString("hex");
    const reqPrev = new Request("http://localhost/api/internal/cron", {
      headers: { authorization: `Bearer ${previous}` },
    });
    expect(
      authenticateCronRequest(reqPrev, { CRON_SECRET: current, CRON_SECRET_PREVIOUS: previous }),
    ).toBe(true);

    const weakPrev = "gere_um_segredo_aleatorio_de_32_bytes";
    const reqWeakPrev = new Request("http://localhost/api/internal/cron", {
      headers: { authorization: `Bearer ${weakPrev}` },
    });
    expect(
      authenticateCronRequest(reqWeakPrev, { CRON_SECRET: current, CRON_SECRET_PREVIOUS: weakPrev }),
    ).toBe(false);
  });
});

describe("AF-11.8 — Limpeza Segura e Verificada de Empresa Excedente (company.server.ts)", () => {
  function createCleanupMock(opts: {
    profiles?: unknown[];
    customers?: unknown[];
    orders?: unknown[];
    profilesErr?: { code: string; message: string } | null;
    customersErr?: { code: string; message: string } | null;
    ordersErr?: { code: string; message: string } | null;
    deleteErr?: { code: string; message: string } | null;
  }) {
    const deletedIds: string[] = [];
    const client = {
      from: (table: string) => {
        if (table === "companies") {
          return {
            delete: () => ({
              eq: async (_col: string, id: string) => {
                deletedIds.push(id);
                return { error: opts.deleteErr ?? null };
              },
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              limit: async () => {
                if (table === "profiles") {
                  return { data: opts.profiles ?? [], error: opts.profilesErr ?? null };
                }
                if (table === "customers") {
                  return { data: opts.customers ?? [], error: opts.customersErr ?? null };
                }
                if (table === "orders") {
                  return { data: opts.orders ?? [], error: opts.ordersErr ?? null };
                }
                return { data: [], error: null };
              },
            }),
          }),
        };
      },
    };
    return { client: client as never, deletedIds };
  }

  it("1. exclui empresa perdedora quando 0 profiles, 0 customers e 0 orders estão vinculados", async () => {
    const { client, deletedIds } = createCleanupMock({});
    const res = await safeCleanupLosingCompany(client, "comp-loser-1", "corr-1");
    expect(res.deleted).toBe(true);
    expect(res.reason).toBe("deleted");
    expect(deletedIds).toEqual(["comp-loser-1"]);
  });

  it("2. JAMAIS exclui empresa vinculada a outro usuário em profiles", async () => {
    const { client, deletedIds } = createCleanupMock({ profiles: [{ id: "other-user" }] });
    const res = await safeCleanupLosingCompany(client, "comp-in-use", "corr-2");
    expect(res.deleted).toBe(false);
    expect(res.reason).toBe("has_linked_profiles");
    expect(deletedIds).toEqual([]);
  });

  it("3. JAMAIS exclui empresa que possui registros em customers", async () => {
    const { client, deletedIds } = createCleanupMock({ customers: [{ id: "cust-1" }] });
    const res = await safeCleanupLosingCompany(client, "comp-with-cust", "corr-3");
    expect(res.deleted).toBe(false);
    expect(res.reason).toBe("has_linked_customers");
    expect(deletedIds).toEqual([]);
  });

  it("4. JAMAIS exclui empresa que possui registros em orders", async () => {
    const { client, deletedIds } = createCleanupMock({ orders: [{ id: "ord-1" }] });
    const res = await safeCleanupLosingCompany(client, "comp-with-ord", "corr-4");
    expect(res.deleted).toBe(false);
    expect(res.reason).toBe("has_linked_orders");
    expect(deletedIds).toEqual([]);
  });

  it("5. detecta e retorna erro explícito quando companies.delete() falha", async () => {
    const { client, deletedIds } = createCleanupMock({
      deleteErr: { code: "42501", message: "permission denied" },
    });
    const res = await safeCleanupLosingCompany(client, "comp-del-err", "corr-5");
    expect(res.deleted).toBe(false);
    expect(res.reason).toBe("delete_failed");
    expect(res.error?.code).toBe("42501");
    expect(deletedIds).toEqual(["comp-del-err"]);
  });

  it("6. aborta exclusão se consulta de verificação (profiles/customers/orders) falhar", async () => {
    const { client, deletedIds } = createCleanupMock({
      ordersErr: { code: "08006", message: "connection lost" },
    });
    const res = await safeCleanupLosingCompany(client, "comp-chk-err", "corr-6");
    expect(res.deleted).toBe(false);
    expect(res.reason).toBe("check_orders_error");
    expect(deletedIds).toEqual([]);
  });

  it("7. executeSetupCompany sob corrida concorrente NUNCA oculta falha de delete como sucesso completo", async () => {
    const authClient = {
      auth: {
        getUser: async () => ({
          data: { user: { id: "user-race-fail", email: "race@example.com" } },
          error: null,
        }),
      },
    };

    const failingCleanupAdmin = {
      from: (table: string) => {
        if (table === "profiles") {
          return {
            select: () => ({
              eq: (col: string) => {
                if (col === "company_id") {
                  return { limit: async () => ({ data: [], error: null }) };
                }
                return {
                  maybeSingle: async () => ({
                    data: { id: "user-race-fail", company_id: null },
                    error: null,
                  }),
                };
              },
            }),
            update: () => ({
              eq: () => ({
                is: () => ({
                  select: () => ({
                    // Simula perda no CAS (outra instância atualizou primeiro)
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "companies") {
          return {
            insert: () => ({
              select: () => ({
                single: async () => ({ data: { id: "comp-orphan-fail" }, error: null }),
              }),
            }),
            delete: () => ({
              eq: async () => ({
                error: { code: "23503", message: "simulated delete failure" },
              }),
            }),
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
        return {};
      },
    };

    await expect(
      executeSetupCompany(
        {
          supabase: authClient as never,
          userId: "user-race-fail",
          claims: { email: "race@example.com" },
        },
        { companyName: "Marmitaria Corrida", fullName: "Operador" },
        { supabaseAdmin: failingCleanupAdmin as never },
      ),
    ).rejects.toThrow(/ORPHAN_COMPANY_CLEANUP_FAILED/);
  });
});
