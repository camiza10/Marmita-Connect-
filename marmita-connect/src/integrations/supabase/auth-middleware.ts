import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./types";
import {
  createCorrelationId,
  logStructuredAuthDiagnostic,
} from "@/lib/auth-diagnostics";
import {
  isValidSupabasePublicAnonKey,
  isValidSupabasePublicUrl,
} from "@/lib/frontend-config-diagnostics";

function isNewSupabaseApiKey(value: string): boolean {
  return value.startsWith("sb_publishable_") || value.startsWith("sb_secret_");
}

function createSupabaseFetch(supabaseKey: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(
      typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
    );

    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }

    if (
      isNewSupabaseApiKey(supabaseKey) &&
      headers.get("Authorization") === `Bearer ${supabaseKey}`
    ) {
      headers.delete("Authorization");
    }

    headers.set("apikey", supabaseKey);
    return fetch(input, { ...init, headers });
  };
}

export function extractBearerTokenFromHeaders(
  headers: Pick<Headers, "get"> | null | undefined,
): string {
  if (!headers) {
    throw new Error("Unauthorized (TOKEN_MISSING): No request headers available");
  }
  const authHeader = headers.get("authorization");
  if (!authHeader) {
    throw new Error("Unauthorized (TOKEN_MISSING): No authorization header provided");
  }
  const trimmedHeader = authHeader.trim();
  if (trimmedHeader === "Bearer") {
    throw new Error("Unauthorized (TOKEN_MISSING): Empty Bearer token");
  }
  if (!trimmedHeader.startsWith("Bearer ")) {
    throw new Error("Unauthorized (TOKEN_INVALID): Only Bearer tokens are supported");
  }
  const token = trimmedHeader.slice(7).trim();
  if (!token) {
    throw new Error("Unauthorized (TOKEN_MISSING): Empty Bearer token");
  }
  if (token.split(".").length !== 3) {
    throw new Error("Unauthorized (TOKEN_INVALID): Malformed JWT token");
  }
  return token;
}

/**
 * CORREÇÃO FOR-08, Missão 3 & AF-04:
 * Valida remotamente a sessão junto ao Supabase Auth (`supabase.auth.getUser`)
 * antes de executar operações privilegiadas que utilizam `supabaseAdmin` (`service_role`).
 * Separa explicitamente os estados:
 * - TOKEN_INVALID (401)
 * - TOKEN_EXPIRED (401)
 * - USER_BANNED (403)
 * - SUPABASE_AUTH_INVALID_CONFIG (chave pública/configuração rejeitada)
 * - SUPABASE_AUTH_UNREACHABLE (falha de rede/timeout)
 */
export async function verifyRemoteSupabaseSession(
  supabase: Pick<SupabaseClient<Database>, "auth">,
  expectedUserId: string,
  token?: string,
  correlationId?: string,
): Promise<{ userId: string; email: string | null; userMetadata: Record<string, unknown> }> {
  const corrId = correlationId ?? createCorrelationId();
  if (!expectedUserId || !supabase?.auth || typeof supabase.auth.getUser !== "function") {
    throw new Error("Acesso negado (TOKEN_INVALID): validação remota de sessão indisponível.");
  }

  let userData: {
    user?: {
      id?: string;
      email?: string | null;
      user_metadata?: Record<string, unknown>;
      banned_until?: string | null;
    } | null;
  } | null = null;
  let userError: { status?: number; code?: string; message?: string } | null = null;

  try {
    const res = token ? await supabase.auth.getUser(token) : await supabase.auth.getUser();
    userData = res.data as typeof userData;
    userError = (res.error ?? null) as typeof userError;
  } catch (err) {
    logStructuredAuthDiagnostic({
      operation: "auth_middleware",
      stage: "remote_session_fetch",
      correlationId: corrId,
      httpStatus: 503,
      error: err,
      errorCode: "SUPABASE_AUTH_UNREACHABLE",
    });
    throw new Error(
      "SUPABASE_AUTH_UNREACHABLE: não foi possível validar a sessão no servidor de autenticação.",
    );
  }

  if (userError || !userData?.user?.id || userData.user.id !== expectedUserId) {
    const rawMsg = (userError?.message ?? "").toLowerCase();
    const rawCode = (userError?.code ?? "").toLowerCase();
    const httpStatus = userError?.status ?? 401;

    if (
      rawMsg.includes("invalid api key") ||
      rawMsg.includes("no api key") ||
      rawCode === "invalid_api_key"
    ) {
      logStructuredAuthDiagnostic({
        operation: "auth_middleware",
        stage: "remote_session_config_check",
        correlationId: corrId,
        httpStatus,
        supabaseErrorCode: userError?.code ?? null,
        errorCode: "SUPABASE_AUTH_INVALID_CONFIG",
      });
      throw new Error(
        "SUPABASE_AUTH_INVALID_CONFIG: chave pública do Supabase Auth inválida ou rejeitada.",
      );
    }

    if (
      httpStatus === 403 ||
      rawMsg.includes("banned") ||
      rawCode === "user_banned"
    ) {
      logStructuredAuthDiagnostic({
        operation: "auth_middleware",
        stage: "remote_session_banned_error",
        correlationId: corrId,
        httpStatus: 403,
        supabaseErrorCode: userError?.code ?? null,
        errorCode: "USER_BANNED",
      });
      throw new Error("Acesso negado (USER_BANNED): conta de usuário suspensa ou revogada.");
    }

    const isExpired =
      rawMsg.includes("expired") ||
      rawMsg.includes("jwt expired") ||
      rawCode === "jwt_expired";
    const code = isExpired ? "TOKEN_EXPIRED" : "TOKEN_INVALID";
    logStructuredAuthDiagnostic({
      operation: "auth_middleware",
      stage: "remote_session_verify",
      correlationId: corrId,
      httpStatus: 401,
      supabaseErrorCode: userError?.code ?? null,
      errorCode: code,
    });
    throw new Error(
      isExpired
        ? "Acesso negado (TOKEN_EXPIRED): sessão expirada. Faça login novamente."
        : "Acesso negado (TOKEN_INVALID): sessão inválida, expirada ou revogada.",
    );
  }

  const bannedUntil = userData.user.banned_until;
  if (typeof bannedUntil === "string" && bannedUntil.trim()) {
    const bannedMs = Date.parse(bannedUntil);
    if (Number.isFinite(bannedMs) && bannedMs > Date.now()) {
      logStructuredAuthDiagnostic({
        operation: "auth_middleware",
        stage: "remote_session_banned_check",
        correlationId: corrId,
        httpStatus: 403,
        errorCode: "USER_BANNED",
      });
      throw new Error("Acesso negado (USER_BANNED): conta de usuário suspensa ou revogada.");
    }
  }

  return {
    userId: userData.user.id,
    email: userData.user.email ?? null,
    userMetadata: (userData.user.user_metadata ?? {}) as Record<string, unknown>,
  };
}

export const requireSupabaseAuth = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    const correlationId = createCorrelationId();
    const SUPABASE_URL = (
      process.env["SUPABASE_URL"] ||
      process.env["VITE_SUPABASE_URL"] ||
      ""
    ).trim();
    const SUPABASE_ANON_KEY = (
      process.env["SUPABASE_ANON_KEY"] ||
      process.env["SUPABASE_PUBLISHABLE_KEY"] ||
      process.env["VITE_SUPABASE_ANON_KEY"] ||
      process.env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
      ""
    ).trim();

    if (!isValidSupabasePublicUrl(SUPABASE_URL) || !isValidSupabasePublicAnonKey(SUPABASE_ANON_KEY)) {
      const err = new Error(
        "SUPABASE_AUTH_INVALID_CONFIG: Configuração pública do Supabase Auth ausente ou inválida no servidor.",
      );
      logStructuredAuthDiagnostic({
        operation: "auth_middleware",
        stage: "env_validation",
        correlationId,
        httpStatus: 500,
        error: err,
        errorCode: "SUPABASE_AUTH_INVALID_CONFIG",
      });
      throw err;
    }

    const request = getRequest();
    let token: string;
    try {
      token = extractBearerTokenFromHeaders(request?.headers);
    } catch (err) {
      logStructuredAuthDiagnostic({
        operation: "auth_middleware",
        stage: "bearer_extraction",
        correlationId,
        httpStatus: 401,
        error: err,
      });
      throw err;
    }

    const supabase = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: {
        fetch: createSupabaseFetch(SUPABASE_ANON_KEY),
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        storage: undefined,
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // AF-11.1: Extrai sub preliminar de getClaims (se disponível) apenas para conferência cruzada,
    // mas SEMPRE executa validação remota no Supabase Auth (auth.getUser) para comprovar que a
    // conta continua ativa, não foi banida/revogada e corresponde exatamente ao sub do token.
    let claimedSub: string | undefined;
    let claims: Record<string, unknown> | undefined;

    const authAny = supabase.auth as unknown as {
      getClaims?: (jwt: string) => Promise<{
        data: { claims?: Record<string, unknown> } | null;
        error: { status?: number; code?: string; message?: string } | null;
      }>;
    };

    if (typeof authAny.getClaims === "function") {
      const claimsRes = await authAny.getClaims(token).catch(() => null);
      if (claimsRes && !claimsRes.error && claimsRes.data?.claims?.["sub"]) {
        claimedSub = String(claimsRes.data.claims["sub"]);
        claims = claimsRes.data.claims;
      }
    }

    let userId: string;
    {
      let userData: {
        user?: {
          id?: string;
          email?: string | null;
          user_metadata?: Record<string, unknown>;
          banned_until?: string | null;
        } | null;
      } | null = null;
      let userError: { status?: number; code?: string; message?: string } | null = null;
      try {
        const res = await supabase.auth.getUser(token);
        userData = res.data;
        userError = (res.error ?? null) as typeof userError;
      } catch (err) {
        logStructuredAuthDiagnostic({
          operation: "auth_middleware",
          stage: "supabase_get_user_network",
          correlationId,
          httpStatus: 503,
          error: err,
          errorCode: "SUPABASE_AUTH_UNREACHABLE",
        });
        throw new Error(
          "SUPABASE_AUTH_UNREACHABLE: Falha de rede ao validar token no Supabase Auth.",
        );
      }

      if (userError || !userData?.user?.id) {
        const rawMsg = (userError?.message ?? "").toLowerCase();
        const rawCode = (userError?.code ?? "").toLowerCase();
        const httpStatus = userError?.status ?? 401;

        if (rawMsg.includes("invalid api key") || rawCode === "invalid_api_key") {
          logStructuredAuthDiagnostic({
            operation: "auth_middleware",
            stage: "supabase_get_user_config",
            correlationId,
            httpStatus,
            supabaseErrorCode: userError?.code ?? null,
            errorCode: "SUPABASE_AUTH_INVALID_CONFIG",
          });
          throw new Error("SUPABASE_AUTH_INVALID_CONFIG: Chave pública do Supabase inválida.");
        }

        if (httpStatus === 403 || rawMsg.includes("banned") || rawCode === "user_banned") {
          logStructuredAuthDiagnostic({
            operation: "auth_middleware",
            stage: "supabase_get_user_banned",
            correlationId,
            httpStatus: 403,
            supabaseErrorCode: userError?.code ?? null,
            errorCode: "USER_BANNED",
          });
          throw new Error("Forbidden (USER_BANNED): Conta de usuário suspensa.");
        }

        const isExpired = rawMsg.includes("expired") || rawMsg.includes("jwt expired") || rawCode === "jwt_expired";
        const code = isExpired ? "TOKEN_EXPIRED" : "TOKEN_INVALID";
        logStructuredAuthDiagnostic({
          operation: "auth_middleware",
          stage: "supabase_get_user_validate",
          correlationId,
          httpStatus: 401,
          supabaseErrorCode: userError?.code ?? null,
          errorCode: code,
        });
        throw new Error(
          isExpired
            ? "Unauthorized (TOKEN_EXPIRED): Token expirado."
            : "Unauthorized (TOKEN_INVALID): Token inválido.",
        );
      }

      const bannedUntil = userData.user.banned_until;
      if (typeof bannedUntil === "string" && bannedUntil.trim()) {
        const bannedMs = Date.parse(bannedUntil);
        if (Number.isFinite(bannedMs) && bannedMs > Date.now()) {
          logStructuredAuthDiagnostic({
            operation: "auth_middleware",
            stage: "supabase_get_user_banned_check",
            correlationId,
            httpStatus: 403,
            errorCode: "USER_BANNED",
          });
          throw new Error("Forbidden (USER_BANNED): Conta de usuário suspensa.");
        }
      }

      if (claimedSub && userData.user.id !== claimedSub) {
        logStructuredAuthDiagnostic({
          operation: "auth_middleware",
          stage: "supabase_sub_mismatch",
          correlationId,
          httpStatus: 401,
          errorCode: "TOKEN_INVALID",
        });
        throw new Error("Unauthorized (TOKEN_INVALID): Identidade do token diverge do usuário autenticado.");
      }

      userId = userData.user.id;
      claims = {
        ...(claims ?? {}),
        sub: userData.user.id,
        email: userData.user.email ?? (claims?.["email"] as string | null) ?? null,
        user_metadata: userData.user.user_metadata ?? (claims?.["user_metadata"] as Record<string, unknown>) ?? {},
      };
    }

    return next({
      context: {
        supabase,
        userId,
        token,
        correlationId,
        remoteSessionVerified: true,
        claims: claims ?? { sub: userId },
      },
    });
  },
);
