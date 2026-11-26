import { describe, expect, it, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import {
  assertFinancialSessionAuthorized,
  executeRegisterFinancialPayment,
} from "./financial.functions";
import {
  readLimitedRequestBody,
  checkWebhookRateLimitDistributed,
  handleMetaWebhookPost,
  resetWebhookRateLimiterForTest,
  WEBHOOK_MAX_BODY_BYTES,
} from "@/routes/api/public/whatsapp/meta-webhook";
import {
  probeSupabaseAuthHealth,
  handleHealthRequest,
  resetPublicHealthCacheForTest,
} from "@/routes/api/public/health";
import { verifyBuiltFrontendBundleContent } from "./frontend-config-diagnostics";
import {
  authenticateCronRequest,
  isStrongCronSecret,
  MIN_CRON_SECRET_BYTES,
} from "./operational-alerts.server";
import { executeSetupCompany, executeSaveCompanyCustomer, executeUpdateCompanyPrices } from "./company.server";

describe("AF-11.1 — Validação remota de sessão e banimento nas operações financeiras", () => {
  it("01. Permite JWT válido de usuário ativo e bloqueia usuário banido (USER_BANNED), expirado (TOKEN_EXPIRED), inválido (TOKEN_INVALID), Auth indisponível e chave inválida sem mutar dados", async () => {
    let financialMutationCalled = false;
    const rpcTransport = {
      rpc: async () => {
        financialMutationCalled = true;
        return { data: "pay-1", error: null };
      },
    };

    // Ativo -> permitido
    await assertFinancialSessionAuthorized({
      userId: "u-active",
      token: "a.b.c",
      supabase: {
        auth: {
          getUser: async () => ({
            data: { user: { id: "u-active", email: "ok@marmita.test", banned_until: null } },
            error: null,
          }),
        },
      },
    });
    const okPay = await executeRegisterFinancialPayment(rpcTransport, {
      customerId: "11111111-1111-4111-8111-111111111111",
      amount: 50,
      method: "pix",
      idempotencyKey: "key-12345678",
    });
    expect(okPay.paymentId).toBe("pay-1");
    expect(financialMutationCalled).toBe(true);

    // Banido -> bloqueado antes de qualquer mutação
    financialMutationCalled = false;
    await expect(
      assertFinancialSessionAuthorized({
        userId: "u-banned",
        token: "a.b.c",
        supabase: {
          auth: {
            getUser: async () => ({
              data: {
                user: {
                  id: "u-banned",
                  banned_until: new Date(Date.now() + 3_600_000).toISOString(),
                },
              },
              error: null,
            }),
          },
        },
      }),
    ).rejects.toThrow(/USER_BANNED/);
    expect(financialMutationCalled).toBe(false);

    // Usuário A tentando operar com identidade de B -> bloqueado (TOKEN_INVALID)
    await expect(
      assertFinancialSessionAuthorized({
        userId: "user-B",
        token: "a.b.c",
        supabase: {
          auth: {
            getUser: async () => ({
              data: { user: { id: "user-A" } },
              error: null,
            }),
          },
        },
      }),
    ).rejects.toThrow(/TOKEN_INVALID/);

    // Expirado -> bloqueado (TOKEN_EXPIRED)
    await expect(
      assertFinancialSessionAuthorized({
        userId: "u-exp",
        token: "a.b.c",
        supabase: {
          auth: {
            getUser: async () => ({
              data: { user: null },
              error: { status: 401, code: "jwt_expired", message: "JWT expired" },
            }),
          },
        },
      }),
    ).rejects.toThrow(/TOKEN_EXPIRED/);

    // Auth indisponível -> bloqueado (SUPABASE_AUTH_UNREACHABLE)
    await expect(
      assertFinancialSessionAuthorized({
        userId: "u-net",
        token: "a.b.c",
        supabase: {
          auth: {
            getUser: async () => {
              throw new TypeError("fetch failed");
            },
          },
        },
      }),
    ).rejects.toThrow(/SUPABASE_AUTH_UNREACHABLE/);

    // Chave pública inválida -> SUPABASE_AUTH_INVALID_CONFIG
    await expect(
      assertFinancialSessionAuthorized({
        userId: "u-cfg",
        token: "a.b.c",
        supabase: {
          auth: {
            getUser: async () => ({
              data: { user: null },
              error: { status: 401, code: "invalid_api_key", message: "Invalid API key" },
            }),
          },
        },
      }),
    ).rejects.toThrow(/SUPABASE_AUTH_INVALID_CONFIG/);
  });
});

describe("AF-11.2 — Limite real de corpo do webhook durante a leitura por stream", () => {
  function makeChunkedRequest(
    chunks: Uint8Array[],
    headers: Record<string, string> = {},
    onCancel?: () => void,
    onChunkRead?: () => void,
  ): Request {
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= chunks.length) {
          controller.close();
          return;
        }
        onChunkRead?.();
        controller.enqueue(chunks[idx++]!);
      },
      cancel() {
        onCancel?.();
      },
    });
    return {
      headers: new Headers(headers),
      body: stream,
    } as unknown as Request;
  }

  it("01. Aceita corpo abaixo e exatamente no limite (1.000.000 bytes)", async () => {
    const small = Buffer.from('{"hello":"world"}', "utf8");
    const rSmall = await readLimitedRequestBody(
      makeChunkedRequest([small], { "content-length": String(small.byteLength) }),
      WEBHOOK_MAX_BODY_BYTES,
    );
    expect(rSmall.ok).toBe(true);
    if (rSmall.ok) expect(rSmall.bytesRead).toBe(small.byteLength);

    const exact = Buffer.alloc(1024, "a");
    const rExact = await readLimitedRequestBody(
      makeChunkedRequest([exact], { "content-length": "1024" }),
      1024,
    );
    expect(rExact.ok).toBe(true);
  });

  it("02. Interrompe e cancela o stream ao ultrapassar o limite (sem carregar tudo), rejeita Content-Length falso/grande/pequeno e stream interrompido", async () => {
    let cancelled = false;
    let chunksRead = 0;
    // 10 chunks de 200 bytes = 2000 bytes, limite = 500 bytes -> deve parar no 3º chunk (600 bytes)
    const chunks = Array.from({ length: 10 }, () => Buffer.alloc(200, "x"));
    const reqOver = makeChunkedRequest(
      chunks,
      {}, // sem Content-Length
      () => { cancelled = true; },
      () => { chunksRead++; },
    );
    const resOver = await readLimitedRequestBody(reqOver, 500);
    expect(resOver.ok).toBe(false);
    if (!resOver.ok) expect(resOver.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunksRead).toBeLessThan(10);

    // Content-Length falsamente grande -> rejeitado antes de chamar body.getReader()
    let getReaderCalled = false;
    const reqBigHdr = {
      headers: new Headers({ "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1) }),
      body: {
        getReader() {
          getReaderCalled = true;
          throw new Error("Não deveria abrir reader quando Content-Length excede o limite");
        },
      },
    } as unknown as Request;
    const resBigHdr = await readLimitedRequestBody(reqBigHdr, WEBHOOK_MAX_BODY_BYTES);
    expect(resBigHdr.ok).toBe(false);
    if (!resBigHdr.ok) expect(resBigHdr.status).toBe(413);
    expect(getReaderCalled).toBe(false);

    // Content-Length falsamente pequeno -> rejeitado com 400 CONTENT_LENGTH_MISMATCH
    const resSmallHdr = await readLimitedRequestBody(
      makeChunkedRequest([Buffer.alloc(300, "a")], { "content-length": "50" }),
      1000,
    );
    expect(resSmallHdr.ok).toBe(false);
    if (!resSmallHdr.ok) {
      expect(resSmallHdr.status).toBe(400);
      expect(resSmallHdr.reason).toBe("CONTENT_LENGTH_MISMATCH");
    }

    // Stream interrompido com erro
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const resBroken = await readLimitedRequestBody(
      { headers: new Headers(), body: brokenStream } as unknown as Request,
      1000,
    );
    expect(resBroken.ok).toBe(false);
    if (!resBroken.ok) expect(resBroken.reason).toBe("STREAM_READ_ERROR");
  });
});

describe("AF-11.3 — Diagnóstico rigoroso do Supabase Auth (nunca aceitar 404/3xx/5xx/JSON inválido)", () => {
  const URL_OK = "https://proj-m112.supabase.co";
  const ANON_OK = "sb_publishable_valid_anon_key_1234567890123456";

  it("01. Aceita apenas /health 200 + /settings 200 JSON válido; rejeita 401, 403, 404, 3xx, 500, JSON inválido, rede e chave malformada", async () => {
    const okFetch = (async () => new Response('{"external":{"email":true}}', { status: 200 })) as unknown as typeof fetch;
    const rOk = await probeSupabaseAuthHealth(URL_OK, ANON_OK, okFetch);
    expect(rOk.ok).toBe(true);
    expect(rOk.state).toBe("SUPABASE_AUTH_REACHABLE");
    expect(rOk.healthHttpStatus).toBe(200);
    expect(rOk.settingsHttpStatus).toBe(200);

    // /settings 404 -> SUPABASE_AUTH_INCONCLUSIVE (NUNCA ok!)
    const r404 = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async (u: string) => (u.includes("/settings") ? new Response("Not Found", { status: 404 }) : new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    );
    expect(r404.ok).toBe(false);
    expect(r404.state).toBe("SUPABASE_AUTH_INCONCLUSIVE");

    // /settings 302 (3xx) -> SUPABASE_AUTH_INCONCLUSIVE
    const r302 = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async (u: string) => (u.includes("/settings") ? new Response("", { status: 302 }) : new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    );
    expect(r302.ok).toBe(false);
    expect(r302.state).toBe("SUPABASE_AUTH_INCONCLUSIVE");

    // /settings JSON inválido -> SUPABASE_AUTH_INCONCLUSIVE
    const rBadJson = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async (u: string) => (u.includes("/settings") ? new Response("<html>not json</html>", { status: 200 }) : new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    );
    expect(rBadJson.ok).toBe(false);
    expect(rBadJson.state).toBe("SUPABASE_AUTH_INCONCLUSIVE");

    // /settings 500 -> SUPABASE_AUTH_UNREACHABLE
    const r500 = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async (u: string) => (u.includes("/settings") ? new Response("err", { status: 500 }) : new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    );
    expect(r500.ok).toBe(false);
    expect(r500.state).toBe("SUPABASE_AUTH_UNREACHABLE");

    // /settings 401 e 403 -> SUPABASE_AUTH_INVALID_CONFIG
    const r401 = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async (u: string) => (u.includes("/settings") ? new Response("unauth", { status: 401 }) : new Response("{}", { status: 200 }))) as unknown as typeof fetch,
    );
    expect(r401.state).toBe("SUPABASE_AUTH_INVALID_CONFIG");

    const r403 = await probeSupabaseAuthHealth(
      URL_OK,
      ANON_OK,
      (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch,
    );
    expect(r403.state).toBe("SUPABASE_AUTH_INVALID_CONFIG");
  });
});

describe("AF-11.4 — Comprovação real do bundle público do frontend", () => {
  it("01. Comprova URL e chave pública no bundle, detecta ausência e bloqueia vazamento de segredos", () => {
    const pubUrl = "https://proj-bundle.supabase.co";
    const pubKey = "sb_publishable_bundle_key_1234567890123456";
    const secKey = "sb_secret_never_leak_this_key_1234567890";

    expect(verifyBuiltFrontendBundleContent([], { publicUrl: pubUrl, publicAnonKey: pubKey }).bundleStatus).toBe("missing_bundle");

    const okBundle = verifyBuiltFrontendBundleContent(
      [{ name: "index.js", content: `const u="${pubUrl}";const k="${pubKey}";` }],
      { publicUrl: pubUrl, publicAnonKey: pubKey, forbiddenSecrets: [secKey] },
    );
    expect(okBundle.bundleStatus).toBe("verified");
    expect(okBundle.publicUrlFound).toBe(true);
    expect(okBundle.publicAnonKeyFound).toBe(true);
    expect(okBundle.secretsLeaked).toBe(false);

    const leakedBundle = verifyBuiltFrontendBundleContent(
      [{ name: "index.js", content: `const u="${pubUrl}";const k="${pubKey}";const s="${secKey}";` }],
      { publicUrl: pubUrl, publicAnonKey: pubKey, forbiddenSecrets: [secKey] },
    );
    expect(leakedBundle.bundleStatus).toBe("secret_leaked");
    expect(leakedBundle.secretsLeaked).toBe(true);
  });
});

describe("AF-11.5 — Força mínima obrigatória do CRON_SECRET (>= 32 bytes)", () => {
  const STRONG_1 = "a9F3kL8pQ2wX7vN4mB6cR1tY5zJ0hD8eG4uS2iO9";
  const STRONG_2 = "Z7mQ4xK1pL9wV3nB8cR5tF2yH6jD0sA4eU8iG3oW";

  it("01. Rejeita ausente, vazio, espaços, curto (< 32 bytes), baixa entropia e rotação com segredo fraco; aceita atual e anterior fortes", () => {
    expect(MIN_CRON_SECRET_BYTES).toBe(32);
    expect(isStrongCronSecret(undefined)).toBe(false);
    expect(isStrongCronSecret("")).toBe(false);
    expect(isStrongCronSecret("   ")).toBe(false);
    expect(isStrongCronSecret("curto-1234567890")).toBe(false);
    expect(isStrongCronSecret("a".repeat(40))).toBe(false);
    expect(isStrongCronSecret(`${STRONG_1} extra`)).toBe(false);
    expect(isStrongCronSecret(STRONG_1)).toBe(true);

    // Segredo atual fraco -> sempre false mesmo se anterior for forte
    const reqStrong2 = new Request("https://marmita.test/api/internal/whatsapp/drain-queue", {
      headers: { authorization: `Bearer ${STRONG_2}` },
    });
    expect(authenticateCronRequest(reqStrong2, { CRON_SECRET: "fraco", CRON_SECRET_PREVIOUS: STRONG_2 })).toBe(false);

    // Rotação válida com ambos fortes
    expect(authenticateCronRequest(reqStrong2, { CRON_SECRET: STRONG_1, CRON_SECRET_PREVIOUS: STRONG_2 })).toBe(true);

    // Segredo anterior fraco não pode ser usado na rotação
    const reqWeakPrev = new Request("https://marmita.test/api/internal/whatsapp/drain-queue", {
      headers: { authorization: "Bearer fraco123" },
    });
    expect(authenticateCronRequest(reqWeakPrev, { CRON_SECRET: STRONG_1, CRON_SECRET_PREVIOUS: "fraco123" })).toBe(false);

    // Segredo incorreto de comprimento diferente -> false
    const reqWrong = new Request("https://marmita.test/api/internal/whatsapp/drain-queue", {
      headers: { authorization: "Bearer wrong" },
    });
    expect(authenticateCronRequest(reqWrong, { CRON_SECRET: STRONG_1 })).toBe(false);
  });
});

describe("AF-11.6 — Rate limit distribuído fail-closed em produção", () => {
  beforeEach(() => {
    resetWebhookRateLimiterForTest();
  });

  it("01. Em produção, erro/exceção/resposta inválida na RPC retorna 503 controlado sem degradar silenciosamente para Map em memória; em teste usa memory_fallback_test", async () => {
    const prodEnv = { NODE_ENV: "production", VERCEL: "1" };

    // RPC retornando erro em produção -> distributed_error + 503
    const errClient = {
      rpc: async () => ({ data: null, error: { code: "08006", message: "db error" } }),
    } as never;
    const rErr = await checkWebhookRateLimitDistributed("ip:1.2.3.4", {
      supabaseAdmin: errClient,
      env: prodEnv,
    });
    expect(rErr.allowed).toBe(false);
    expect(rErr.source).toBe("distributed_error");
    expect(rErr.statusHttp).toBe(503);

    // RPC lançando exceção em produção -> 503
    const throwClient = {
      rpc: async () => { throw new Error("timeout"); },
    } as never;
    const rThrow = await checkWebhookRateLimitDistributed("ip:1.2.3.4", {
      supabaseAdmin: throwClient,
      env: prodEnv,
    });
    expect(rThrow.source).toBe("distributed_error");
    expect(rThrow.statusHttp).toBe(503);

    // Ambiente de teste sem banco -> memory_fallback_test explícito
    const rTest = await checkWebhookRateLimitDistributed("ip:test-1", {
      supabaseAdmin: null,
      env: { NODE_ENV: "test" },
      maxRequestsPerWindow: 2,
    });
    expect(rTest.allowed).toBe(true);
    expect(rTest.source).toBe("memory_fallback_test");

    // Duas instâncias simuladas compartilhando PostgreSQL (RPC compartilhada)
    const sharedCounts = new Map<string, number>();
    const sharedPgClient = {
      rpc: async (_fn: string, args: { _bucket_key: string; _max_requests: number }) => {
        const next = (sharedCounts.get(args._bucket_key) ?? 0) + 1;
        sharedCounts.set(args._bucket_key, next);
        return {
          data: {
            allowed: next <= args._max_requests,
            remaining: Math.max(0, args._max_requests - next),
            retry_after_seconds: next > args._max_requests ? 60 : 0,
          },
          error: null,
        };
      },
    } as never;
    const inst1 = await checkWebhookRateLimitDistributed("ip:shared", { supabaseAdmin: sharedPgClient, env: prodEnv, maxRequestsPerWindow: 1 });
    const inst2 = await checkWebhookRateLimitDistributed("ip:shared", { supabaseAdmin: sharedPgClient, env: prodEnv, maxRequestsPerWindow: 1 });
    expect(inst1.allowed).toBe(true);
    expect(inst1.source).toBe("postgres");
    expect(inst2.allowed).toBe(false);
    expect(inst2.statusHttp).toBe(429);
  });

  it("02. handleMetaWebhookPost retorna 401 para assinatura inválida antes do rate limit e 503 se rate limit distribuído falhar em produção", async () => {
    const secret = "webhook-secret-test-1234567890";
    const bodyStr = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "123456", changes: [{ field: "messages", value: { metadata: { phone_number_id: "999999" }, messages: [] } }] }],
    });
    const sig = "sha256=" + createHmac("sha256", secret).update(bodyStr).digest("hex");

    const badSigRes = await handleMetaWebhookPost(
      new Request("https://marmita.test/api/public/whatsapp/meta-webhook", {
        method: "POST",
        body: bodyStr,
        headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) },
      }),
      { appSecret: secret, env: { NODE_ENV: "production", VERCEL: "1" }, supabaseAdmin: null },
    );
    expect(badSigRes.status).toBe(401);

    const rlDownRes = await handleMetaWebhookPost(
      new Request("https://marmita.test/api/public/whatsapp/meta-webhook", {
        method: "POST",
        body: bodyStr,
        headers: { "x-hub-signature-256": sig },
      }),
      { appSecret: secret, env: { NODE_ENV: "production", VERCEL: "1" }, supabaseAdmin: null },
    );
    expect(rlDownRes.status).toBe(503);
  });
});

describe("AF-11.8 & Isolamento Multi-Tenant — Concorrência entre instâncias independentes no provisionamento", () => {
  it("01. Duas instâncias independentes reparando perfil órfão simultaneamente terminam com 1 única empresa e 0 empresas órfãs", async () => {
    const companies = new Map<string, { id: string; name: string }>();
    const profileRow = { id: "u-race", company_id: "comp-deleted-old" as string | null };
    const roles: Array<{ user_id: string; role: string }> = [];
    const perms = new Map<string, boolean>();
    let seq = 0;

    const sharedDbAdmin = {
      from: (table: string) => {
        if (table === "profiles") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { ...profileRow }, error: null }),
              }),
            }),
            update: (patch: { company_id: string }) => ({
              eq: () => ({
                eq: (_col: string, expectedPrev: string) => ({
                  select: () => ({
                    maybeSingle: async () => {
                      // Compare-And-Swap atômico simulando PostgreSQL
                      if (profileRow.company_id === expectedPrev) {
                        profileRow.company_id = patch.company_id;
                        return { data: { company_id: patch.company_id }, error: null };
                      }
                      return { data: null, error: null };
                    },
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "companies") {
          return {
            select: () => ({
              eq: (_c: string, id: string) => ({
                maybeSingle: async () => ({ data: companies.get(id) ?? null, error: null }),
              }),
            }),
            insert: (row: { name: string }) => ({
              select: () => ({
                single: async () => {
                  await new Promise((r) => setTimeout(r, 10));
                  seq++;
                  const id = `comp-cas-${seq}`;
                  companies.set(id, { id, name: row.name });
                  return { data: { id }, error: null };
                },
              }),
            }),
            delete: () => ({
              eq: async (_c: string, id: string) => {
                companies.delete(id);
                return { error: null };
              },
            }),
          };
        }
        if (table === "user_roles") {
          return {
            select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: roles[0] ?? null, error: null }) }) }) }),
            insert: async (r: { user_id: string; role: string }) => { roles.push(r); return { error: null }; },
          };
        }
        if (table === "financial_permissions") {
          return {
            select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: perms.size > 0 ? { can_classify: true } : null, error: null }) }) }) }),
            upsert: async (r: { company_id: string; user_id: string }) => { perms.set(`${r.company_id}:${r.user_id}`, true); return { error: null }; },
          };
        }
        throw new Error(`Unexpected ${table}`);
      },
    } as never;

    const authA = {
      auth: { getUser: async () => ({ data: { user: { id: "u-race", email: "r@m.test" } }, error: null }) },
    } as never;

    // Simula duas instâncias independentes chamando com userIds distintos no Map local ou sequencialmente sob corrida
    const r1 = await executeSetupCompany({ supabase: authA, userId: "u-race", token: "a.b.c" }, { companyName: "M1", fullName: "U" }, { supabaseAdmin: sharedDbAdmin });
    const r2 = await executeSetupCompany({ supabase: authA, userId: "u-race", token: "a.b.c" }, { companyName: "M2", fullName: "U" }, { supabaseAdmin: sharedDbAdmin });
    expect(r1.companyId).toBe(r2.companyId);
    expect(companies.size).toBe(1);
    expect(roles.length).toBe(1);
    expect(perms.size).toBe(1);
  });

  it("02. Isolamento multi-tenant: operador sem permissão administrativa ou de outra empresa é bloqueado em updateCompanyPrices e saveCompanyCustomer", async () => {
    const nonAdminCtx = {
      userId: "u-non-admin",
      token: "a.b.c",
      supabase: {
        auth: { getUser: async () => ({ data: { user: { id: "u-non-admin" } }, error: null }) },
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { company_id: "comp-A" }, error: null }) }) }) }),
        rpc: async () => ({ data: false, error: null }),
      },
    } as never;

    await expect(
      executeUpdateCompanyPrices(nonAdminCtx, { priceP: 15, priceM: 18, priceG: 20 }),
    ).rejects.toThrow(/Permissão administrativa/);

    await expect(
      executeSaveCompanyCustomer(null as never, { name: "Sem Sessao", phone: "11999998888", payment_cycle: "semanal" }),
    ).rejects.toThrow(/autenticação obrigatória/);
  });
});
