import { createFileRoute } from "@tanstack/react-router";
import {
  authenticateCronRequest,
  inspectOperationalQueueHealth,
  isStrongCronSecret,
} from "@/lib/operational-alerts.server";
import {
  createCorrelationId,
  detectRuntimeEnv,
  logStructuredAuthDiagnostic,
  type SupabaseAuthDiagnosticState,
} from "@/lib/auth-diagnostics";
import {
  evaluateFrontendPublicConfig,
  isPlaceholderPublicValue,
  isValidSupabasePublicAnonKey,
  isValidSupabasePublicUrl,
  type BuiltBundleVerificationResult,
  type FrontendPublicConfigDiagnostics,
} from "@/lib/frontend-config-diagnostics";
import { inspectBuiltFrontendBundleFromDisk } from "@/lib/frontend-bundle-inspector.server";

const PUBLIC_HEALTH_CACHE_TTL_MS = 5_000;

export type PublicHealthChecks = {
  server: "ok";
  supabaseConfig: "ok" | "misconfigured";
  frontendConfig: "ok" | "misconfigured" | "unverified";
  postgresql: "ok" | "down";
  supabaseAuth: "ok" | "misconfigured" | "inconclusive" | "down";
};

export type SupabaseAuthProbeResult = {
  ok: boolean;
  state: Extract<
    SupabaseAuthDiagnosticState,
    | "SUPABASE_AUTH_REACHABLE"
    | "SUPABASE_AUTH_UNREACHABLE"
    | "SUPABASE_AUTH_INVALID_CONFIG"
    | "SUPABASE_AUTH_INCONCLUSIVE"
  >;
  httpStatus: number | null;
  healthHttpStatus: number | null;
  settingsHttpStatus: number | null;
};

let cachedPublicHealth: {
  expiresAtMs: number;
  statusHttp: number;
  body: {
    status: "ok" | "degraded" | "down";
    checks: PublicHealthChecks;
    checkedAt: string;
  };
} | null = null;

export function resetPublicHealthCacheForTest() {
  cachedPublicHealth = null;
}

/**
 * AF-04 & AF-11.3: Diagnostica o Supabase Auth com rigor:
 * - SUPABASE_AUTH_INVALID_CONFIG: URL/chave pública malformada, ausente, placeholder, sb_secret_ ou 401/403.
 * - SUPABASE_AUTH_UNREACHABLE: falha de rede, timeout ou HTTP 5xx.
 * - SUPABASE_AUTH_INCONCLUSIVE: HTTP 3xx, 404 ou corpo JSON inválido em /auth/v1/settings (JAMAIS aceita 404 como OK!).
 * - SUPABASE_AUTH_REACHABLE: /auth/v1/health 2xx E /auth/v1/settings 2xx com JSON objeto válido.
 */
export async function probeSupabaseAuthHealth(
  supabaseUrl: string,
  anonKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SupabaseAuthProbeResult> {
  if (!isValidSupabasePublicUrl(supabaseUrl) || !isValidSupabasePublicAnonKey(anonKey)) {
    return {
      ok: false,
      state: "SUPABASE_AUTH_INVALID_CONFIG",
      httpStatus: null,
      healthHttpStatus: null,
      settingsHttpStatus: null,
    };
  }

  const baseUrl = supabaseUrl.trim().replace(/\/$/, "");
  const cleanKey = anonKey.trim();

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const healthRes = await fetchImpl(`${baseUrl}/auth/v1/health`, {
        method: "GET",
        headers: { apikey: cleanKey },
        redirect: "manual",
        signal: controller.signal,
      });
      const healthStatus = healthRes.status;

      if (healthStatus === 401 || healthStatus === 403) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INVALID_CONFIG",
          httpStatus: healthStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: null,
        };
      }
      if ((healthStatus >= 300 && healthStatus < 400) || healthStatus === 404) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INCONCLUSIVE",
          httpStatus: healthStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: null,
        };
      }
      if (!healthRes.ok) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_UNREACHABLE",
          httpStatus: healthStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: null,
        };
      }

      // Validação não-autenticada da chave pública em /auth/v1/settings (sem usuários reais e sem simular login)
      const settingsRes = await fetchImpl(`${baseUrl}/auth/v1/settings`, {
        method: "GET",
        headers: { apikey: cleanKey },
        redirect: "manual",
        signal: controller.signal,
      });
      const settingsStatus = settingsRes.status;

      if (settingsStatus === 401 || settingsStatus === 403) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INVALID_CONFIG",
          httpStatus: settingsStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: settingsStatus,
        };
      }
      if ((settingsStatus >= 300 && settingsStatus < 400) || settingsStatus === 404) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INCONCLUSIVE",
          httpStatus: settingsStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: settingsStatus,
        };
      }
      if (settingsStatus >= 500 || !settingsRes.ok) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_UNREACHABLE",
          httpStatus: settingsStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: settingsStatus,
        };
      }

      let parsedBody: unknown;
      try {
        parsedBody = await settingsRes.json();
      } catch {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INCONCLUSIVE",
          httpStatus: settingsStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: settingsStatus,
        };
      }

      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        return {
          ok: false,
          state: "SUPABASE_AUTH_INCONCLUSIVE",
          httpStatus: settingsStatus,
          healthHttpStatus: healthStatus,
          settingsHttpStatus: settingsStatus,
        };
      }

      return {
        ok: true,
        state: "SUPABASE_AUTH_REACHABLE",
        httpStatus: settingsStatus,
        healthHttpStatus: healthStatus,
        settingsHttpStatus: settingsStatus,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {
      ok: false,
      state: "SUPABASE_AUTH_UNREACHABLE",
      httpStatus: null,
      healthHttpStatus: null,
      settingsHttpStatus: null,
    };
  }
}

export async function handleHealthRequest(
  request?: Request,
  deps?: {
    fetchImpl?: typeof fetch;
    bundleRootDir?: string;
    bundleInspectionOverride?: BuiltBundleVerificationResult;
    frontendConfigOverride?: {
      viteSupabaseUrl?: string;
      viteSupabaseAnonKey?: string;
      bundleVerified?: boolean | null;
    };
    supabaseAdminOverride?: {
      from: (table: string) => { select: (cols: string) => { limit: (n: number) => PromiseLike<{ error: unknown }> } };
    };
  },
): Promise<Response> {
  const isAuthorizedMonitor = request ? authenticateCronRequest(request) : false;
  const nowMs = Date.now();
  const correlationId = createCorrelationId();

  if (!isAuthorizedMonitor && cachedPublicHealth && cachedPublicHealth.expiresAtMs > nowMs) {
    return new Response(JSON.stringify(cachedPublicHealth.body), {
      status: cachedPublicHealth.statusHttp,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=5",
      },
    });
  }

  const serverSupabaseUrl = (process.env["SUPABASE_URL"] || process.env["VITE_SUPABASE_URL"] || "").trim();
  const anonKey = (
    process.env["SUPABASE_ANON_KEY"] ||
    process.env["SUPABASE_PUBLISHABLE_KEY"] ||
    process.env["VITE_SUPABASE_ANON_KEY"] ||
    process.env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
    ""
  ).trim();
  const serviceRoleKey = (process.env["SUPABASE_SERVICE_ROLE_KEY"] || "").trim();

  const configDiagnostics = {
    supabaseUrlConfigured: Boolean(serverSupabaseUrl) && !isPlaceholderPublicValue(serverSupabaseUrl),
    supabaseUrlValid: isValidSupabasePublicUrl(serverSupabaseUrl),
    supabaseAnonKeyConfigured: Boolean(anonKey) && !isPlaceholderPublicValue(anonKey),
    supabaseAnonKeyFormatValid: isValidSupabasePublicAnonKey(anonKey),
    supabaseServiceRoleConfigured:
      Boolean(serviceRoleKey) && !isPlaceholderPublicValue(serviceRoleKey),
    supabaseServiceRoleNotPublishable:
      Boolean(serviceRoleKey) && !serviceRoleKey.startsWith("sb_publishable_"),
    cronSecretStrong: isStrongCronSecret(process.env["CRON_SECRET"]),
  };

  const supabaseConfigOk =
    configDiagnostics.supabaseUrlConfigured &&
    configDiagnostics.supabaseUrlValid &&
    configDiagnostics.supabaseAnonKeyConfigured &&
    configDiagnostics.supabaseAnonKeyFormatValid &&
    configDiagnostics.supabaseServiceRoleConfigured &&
    configDiagnostics.supabaseServiceRoleNotPublishable;

  // AF-03 & AF-11.4: Configuração pública do frontend + inspeção real recursiva do bundle em disco
  const frontendConfigDiagnostics: FrontendPublicConfigDiagnostics =
    evaluateFrontendPublicConfig(deps?.frontendConfigOverride);

  const bundleVerification: BuiltBundleVerificationResult =
    deps?.bundleInspectionOverride ??
    inspectBuiltFrontendBundleFromDisk({
      ...(deps?.bundleRootDir ? { rootDir: deps.bundleRootDir } : {}),
      env: {
        ...process.env,
        ...(deps?.frontendConfigOverride?.viteSupabaseUrl !== undefined
          ? { VITE_SUPABASE_URL: deps.frontendConfigOverride.viteSupabaseUrl }
          : {}),
        ...(deps?.frontendConfigOverride?.viteSupabaseAnonKey !== undefined
          ? { VITE_SUPABASE_ANON_KEY: deps.frontendConfigOverride.viteSupabaseAnonKey }
          : {}),
      },
    });

  let frontendCheckStatus: "ok" | "misconfigured" | "unverified";
  if (
    bundleVerification.bundleStatus === "secret_leaked" ||
    bundleVerification.bundleStatus === "missing_public_config"
  ) {
    frontendCheckStatus = "misconfigured";
  } else if (bundleVerification.bundleStatus === "verified") {
    frontendCheckStatus = frontendConfigDiagnostics.status;
  } else if (deps?.frontendConfigOverride?.bundleVerified === false) {
    frontendCheckStatus = "unverified";
  } else if (
    deps?.frontendConfigOverride &&
    deps?.bundleRootDir === undefined &&
    deps?.bundleInspectionOverride === undefined
  ) {
    // Compatibilidade com testes unitários legados sem fixture de build em disco
    frontendCheckStatus = frontendConfigDiagnostics.status;
  } else {
    // Runtime real com missing_bundle ou incomplete_bundle: jamais declara "ok"
    frontendCheckStatus =
      frontendConfigDiagnostics.status === "misconfigured" ? "misconfigured" : "unverified";
  }

  const requiredEnv = {
    supabaseUrl: configDiagnostics.supabaseUrlValid,
    supabaseServiceRole:
      configDiagnostics.supabaseServiceRoleConfigured &&
      configDiagnostics.supabaseServiceRoleNotPublishable,
    cronSecretStrong: configDiagnostics.cronSecretStrong,
    geminiApiKey: Boolean(process.env["GEMINI_API_KEY"]),
    whatsappVerifyToken: Boolean(process.env["WHATSAPP_VERIFY_TOKEN"]),
    whatsappAppSecret: Boolean(process.env["WHATSAPP_APP_SECRET"]),
  };

  const authProbe = await probeSupabaseAuthHealth(
    serverSupabaseUrl,
    anonKey,
    deps?.fetchImpl ?? fetch,
  );

  let dbConnected = false;
  let queueHealth: Awaited<ReturnType<typeof inspectOperationalQueueHealth>> | null = null;
  const checkedAt = new Date(nowMs).toISOString();

  if (supabaseConfigOk || deps?.supabaseAdminOverride) {
    try {
      const adminClient =
        deps?.supabaseAdminOverride ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

      if (!isAuthorizedMonitor) {
        const ping = await adminClient.from("companies").select("id").limit(1);
        dbConnected = !ping.error;
      } else {
        queueHealth = await inspectOperationalQueueHealth(adminClient as never);
        dbConnected = queueHealth.dbConnected;
      }
    } catch (err) {
      dbConnected = false;
      logStructuredAuthDiagnostic({
        operation: "health_check",
        stage: "postgresql_ping",
        correlationId,
        error: err,
      });
    }
  }

  const supabaseAuthCheck: "ok" | "misconfigured" | "inconclusive" | "down" =
    authProbe.state === "SUPABASE_AUTH_REACHABLE"
      ? "ok"
      : authProbe.state === "SUPABASE_AUTH_INVALID_CONFIG"
        ? "misconfigured"
        : authProbe.state === "SUPABASE_AUTH_INCONCLUSIVE"
          ? "inconclusive"
          : "down";

  const checks: PublicHealthChecks = {
    server: "ok",
    supabaseConfig: supabaseConfigOk ? "ok" : "misconfigured",
    frontendConfig: frontendCheckStatus,
    postgresql: dbConnected ? "ok" : "down",
    supabaseAuth: supabaseAuthCheck,
  };

  const allCriticalOk =
    checks.supabaseConfig === "ok" &&
    checks.frontendConfig === "ok" &&
    checks.postgresql === "ok" &&
    checks.supabaseAuth === "ok";

  const overallStatus: "ok" | "degraded" | "down" = allCriticalOk
    ? queueHealth && !queueHealth.healthy
      ? "degraded"
      : "ok"
    : dbConnected || authProbe.ok
      ? "degraded"
      : "down";

  const statusHttp = allCriticalOk ? 200 : 503;

  if (!isAuthorizedMonitor) {
    const publicBody = {
      status: overallStatus,
      checks,
      checkedAt,
    };

    cachedPublicHealth = {
      expiresAtMs: nowMs + PUBLIC_HEALTH_CACHE_TTL_MS,
      statusHttp,
      body: publicBody,
    };

    return new Response(JSON.stringify(publicBody), {
      status: statusHttp,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": allCriticalOk ? "public, max-age=5" : "no-store",
      },
    });
  }

  return new Response(
    JSON.stringify({
      status: overallStatus,
      checks,
      dbConnected,
      authReachable: authProbe.ok,
      authState: authProbe.state,
      authHttpStatus: authProbe.httpStatus,
      authHealthHttpStatus: authProbe.healthHttpStatus,
      authSettingsHttpStatus: authProbe.settingsHttpStatus,
      configDiagnostics,
      frontendConfigDiagnostics,
      bundleStatus: bundleVerification.bundleStatus,
      bundleVerification,
      queue: queueHealth?.counts ?? null,
      configuredIntegrations: requiredEnv,
      runtimeEnv: detectRuntimeEnv(),
      correlationId,
      checkedAt: queueHealth?.checkedAt ?? checkedAt,
    }),
    {
      status: statusHttp,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

export const Route = createFileRoute("/api/public/health")({
  server: {
    handlers: {
      GET: async ({ request }) => handleHealthRequest(request),
    },
  },
});
