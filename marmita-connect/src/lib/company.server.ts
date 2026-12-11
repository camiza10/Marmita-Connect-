import { requireWhatsAppQueue } from "./whatsapp-environment";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { verifyRemoteSupabaseSession } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import {
  MAX_MANUAL_RETRIES,
  MANUAL_RETRY_COOLDOWN_SECONDS,
} from "./interpret.server";
import { normalizePhone, isValidNormalizedPhone } from "./format";
import { evaluateManualRetryPreparationOutcome } from "./company.functions";
import { createCorrelationId, logStructuredAuthDiagnostic } from "./auth-diagnostics";

const setupSchema = z
  .object({
    companyName: z.string().max(120).optional().default(""),
    fullName: z.string().max(120).optional().default(""),
  })
  .strict();

const parseSchema = z.object({
  phone: z.string().max(30).optional().default(""),
  body: z.string().min(1).max(2000),
  externalId: z.string().uuid().optional(),
  messageId: z.string().uuid().optional(),
});

const retrySchema = z.object({
  messageId: z.string().uuid().optional(),
});

const updatePricesSchema = z
  .object({
    priceP: z.number().finite().min(0).max(10_000),
    priceM: z.number().finite().min(0).max(10_000),
    priceG: z.number().finite().min(0).max(10_000),
  })
  .strict();

const upsertCustomerSchema = z
  .object({
    id: z.string().uuid().optional(),
    name: z.string().trim().min(2).max(160),
    phone: z.string().trim().min(8).max(30),
    address: z.string().max(300).nullable().optional(),
    notes: z.string().max(1000).nullable().optional(),
    payment_cycle: z.enum(["diario", "semanal", "quinzenal", "mensal"]).default("semanal"),
  })
  .strict();

const inspectLgpdSchema = z
  .object({
    customerId: z.string().uuid(),
  })
  .strict();

const anonymizeLgpdSchema = z
  .object({
    customerId: z.string().uuid(),
    scope: z.enum(["dados_complementares", "anonimizacao_completa"]),
    confirmToken: z.string().trim().min(10).max(100),
    protocol: z.string().trim().min(3).max(240),
  })
  .strict();

const inFlightCompanySetupByUser = new Map<string, Promise<{ companyId: string }>>();
const inFlightManualRetries = new Map<
  string,
  Promise<{ total: number; recovered: number; failed: number }>
>();

export type CompanyOperatorAuthContext = {
  supabase: SupabaseClient<Database>;
  userId: string;
  token?: string;
};

export type LgpdCustomerInspectionResult = {
  customer_id: string;
  has_open_debt: boolean;
  open_debt_amount: number;
  has_pending_classification: boolean;
  pending_orders_count: number;
  orders_count: number;
  payments_count: number;
  messages_count: number;
  allowed_scopes: ("dados_complementares" | "anonimizacao_completa")[];
  legal_basis_summary: string;
};

export type LgpdCustomerAnonymizationResult = {
  customer_id: string;
  scope_executed: "dados_complementares" | "anonimizacao_completa";
  redacted_messages_count: number;
  financial_records_preserved: boolean;
  protocol: string;
  audit_id?: string | null;
};

export type SafeLosingCompanyCleanupResult = {
  deleted: boolean;
  reason:
    | "deleted"
    | "has_linked_profiles"
    | "has_linked_customers"
    | "has_linked_orders"
    | "check_profiles_error"
    | "check_customers_error"
    | "check_orders_error"
    | "delete_failed";
  error?: { code?: string; message?: string } | null;
};

async function checkTableHasRowsForCompany(
  supabaseAdmin: SupabaseClient<Database>,
  table: "profiles" | "customers" | "orders",
  companyId: string,
): Promise<{ hasRows: boolean; error: { code?: string; message?: string } | null }> {
  const fromBuilder = supabaseAdmin.from(table) as unknown as {
    select?: (cols: string) => {
      eq?: (col: string, val: string) => {
        limit?: (n: number) => PromiseLike<{ data?: unknown; error?: { code?: string; message?: string } | null }>;
        maybeSingle?: () => PromiseLike<{ data?: unknown; error?: { code?: string; message?: string } | null }>;
        then?: PromiseLike<{ data?: unknown; error?: { code?: string; message?: string } | null }>["then"];
      };
    };
  };

  if (typeof fromBuilder?.select !== "function") {
    return {
      hasRows: false,
      error: { code: "CLIENT_UNSUPPORTED", message: `Consulta de verificação indisponível para ${table}.` },
    };
  }

  const eqBuilder = fromBuilder.select("id").eq?.("company_id", companyId);
  if (!eqBuilder) {
    return {
      hasRows: false,
      error: { code: "CLIENT_UNSUPPORTED", message: `Filtro company_id indisponível para ${table}.` },
    };
  }

  let res: { data?: unknown; error?: { code?: string; message?: string } | null };
  if (typeof eqBuilder.limit === "function") {
    res = await eqBuilder.limit(1);
  } else if (typeof eqBuilder.then === "function") {
    res = await (eqBuilder as PromiseLike<{ data?: unknown; error?: { code?: string; message?: string } | null }>);
  } else if (typeof eqBuilder.maybeSingle === "function") {
    res = await eqBuilder.maybeSingle();
  } else {
    return {
      hasRows: false,
      error: { code: "CLIENT_UNSUPPORTED", message: `Execução de consulta indisponível para ${table}.` },
    };
  }

  if (res?.error) {
    return { hasRows: false, error: res.error };
  }

  const rows = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : [];
  return { hasRows: rows.length > 0, error: null };
}

/**
 * CORREÇÃO AF-11.8 (Limpeza segura e verificada de empresa excedente perdedora):
 * 1. Verifica explicitamente que a empresa candidata NÃO possui nenhum registro vinculado em
 *    `profiles`, `customers` ou `orders` antes de tentar excluí-la (jamais apaga empresa
 *    vinculada a outro usuário ou com dados legítimos).
 * 2. Verifica explicitamente o retorno de `companies.delete().eq("id", candidateCompanyId)`.
 * 3. Em caso de erro em qualquer consulta ou na exclusão, registra erro estruturado
 *    `ORPHAN_COMPANY_CLEANUP_FAILED` e retorna falha explícita (jamais oculta como sucesso).
 */
export async function safeCleanupLosingCompany(
  supabaseAdmin: SupabaseClient<Database>,
  candidateCompanyId: string,
  correlationId: string,
): Promise<SafeLosingCompanyCleanupResult> {
  const checks: Array<{
    table: "profiles" | "customers" | "orders";
    linkedReason: "has_linked_profiles" | "has_linked_customers" | "has_linked_orders";
    errorReason: "check_profiles_error" | "check_customers_error" | "check_orders_error";
  }> = [
    { table: "profiles", linkedReason: "has_linked_profiles", errorReason: "check_profiles_error" },
    { table: "customers", linkedReason: "has_linked_customers", errorReason: "check_customers_error" },
    { table: "orders", linkedReason: "has_linked_orders", errorReason: "check_orders_error" },
  ];

  for (const chk of checks) {
    const res = await checkTableHasRowsForCompany(supabaseAdmin, chk.table, candidateCompanyId);
    if (res.error) {
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: `cleanup_verify_${chk.table}`,
        correlationId,
        httpStatus: 500,
        supabaseErrorCode: res.error.code ?? null,
        error: res.error,
        errorCode: "ORPHAN_COMPANY_CLEANUP_FAILED",
      });
      return { deleted: false, reason: chk.errorReason, error: res.error };
    }
    if (res.hasRows) {
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: `cleanup_skip_${chk.table}_linked`,
        correlationId,
        httpStatus: 409,
        error: new Error(`Empresa candidata possui registros ativos em ${chk.table}; exclusão abortada.`),
        errorCode: "ORPHAN_COMPANY_CLEANUP_SKIPPED_IN_USE",
      });
      return { deleted: false, reason: chk.linkedReason };
    }
  }

  const deleteRes = await supabaseAdmin.from("companies").delete().eq("id", candidateCompanyId);
  if (deleteRes?.error) {
    logStructuredAuthDiagnostic({
      operation: "setup_company",
      stage: "cleanup_delete_losing_company",
      correlationId,
      httpStatus: 500,
      supabaseErrorCode: deleteRes.error.code ?? null,
      error: deleteRes.error,
      errorCode: "ORPHAN_COMPANY_CLEANUP_FAILED",
    });
    return { deleted: false, reason: "delete_failed", error: deleteRes.error };
  }

  return { deleted: true, reason: "deleted" };
}

export async function authorizeCompanyOperatorOperation(
  context: CompanyOperatorAuthContext | null | undefined,
): Promise<{ companyId: string; userId: string }> {
  if (!context?.userId || !context?.supabase) {
    throw new Error("Acesso negado: autenticação obrigatória.");
  }

  if (context.supabase.auth && typeof context.supabase.auth.getUser === "function") {
    await verifyRemoteSupabaseSession(context.supabase, context.userId, context.token);
  }

  const profile = await context.supabase
    .from("profiles")
    .select("company_id")
    .eq("id", context.userId)
    .maybeSingle();

  const companyId = profile.data?.company_id;
  if (profile.error || !companyId) {
    throw new Error("Empresa não encontrada.");
  }

  const maybeRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
      ) => PromiseLike<{ data: string | null; error: { code?: string; message?: string } | null }>;
    }
  ).rpc;

  if (typeof maybeRpc !== "function") {
    throw new Error("Permissão financeira/operacional necessária.");
  }

  let opCheck: { data: string | null; error: { code?: string; message?: string } | null };
  try {
    opCheck = await maybeRpc.call(context.supabase, "financial_require_operator");
  } catch {
    throw new Error("Permissão financeira/operacional necessária.");
  }

  if (opCheck.error || !opCheck.data || opCheck.data !== companyId) {
    throw new Error("Permissão financeira/operacional necessária.");
  }

  return { companyId, userId: context.userId };
}

export async function authorizeCompanyAdminOperation(
  context: CompanyOperatorAuthContext | null | undefined,
): Promise<{ companyId: string; userId: string }> {
  if (!context?.userId || !context?.supabase) {
    throw new Error("Acesso negado: autenticação obrigatória.");
  }

  if (context.supabase.auth && typeof context.supabase.auth.getUser === "function") {
    await verifyRemoteSupabaseSession(context.supabase, context.userId, context.token);
  }

  const profile = await context.supabase
    .from("profiles")
    .select("company_id")
    .eq("id", context.userId)
    .maybeSingle();

  const companyId = profile.data?.company_id;
  if (profile.error || !companyId) {
    throw new Error("Empresa não encontrada.");
  }

  const maybeRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{ data: boolean | null; error: { code?: string; message?: string } | null }>;
    }
  ).rpc;

  if (typeof maybeRpc !== "function") {
    throw new Error("Permissão administrativa necessária para executar esta operação.");
  }

  let adminCheck: { data: boolean | null; error: { code?: string; message?: string } | null };
  try {
    adminCheck = await maybeRpc.call(context.supabase, "is_company_admin", {
      _company_id: companyId,
    });
  } catch {
    throw new Error("Permissão administrativa necessária para executar esta operação.");
  }

  if (adminCheck.error || adminCheck.data !== true) {
    throw new Error("Permissão administrativa necessária para executar esta operação.");
  }

  return { companyId, userId: context.userId };
}

/**
 * CORREÇÃO AF-01 (MISSÃO 11) & AF-11.8 (MISSÃO 11.3):
 * Provisionamento idempotente, seguro e reparável da marmitaria sem nova migration:
 * 1. Identifica o usuário exclusivamente pelo JWT validado remotamente (jamais aceita companyId/userId externo).
 * 2. Verifica perfil existente, existência real da empresa associada, role administrativa e permissões financeiras.
 * 3. Em corrida entre instâncias independentes, usa CAS otimista + limpeza segura verificada
 *    (`safeCleanupLosingCompany`), jamais ocultando falha de limpeza como sucesso completo.
 * 4. NOTA DE CONCORRÊNCIA: testes unitários com mocks validam apenas a lógica da aplicação;
 *    a comprovação real de concorrência exige PostgreSQL em staging (e atomicidade absoluta
 *    no banco depende da proposta técnica da Migration 0024).
 */
export async function executeSetupCompany(
  context: CompanyOperatorAuthContext & { claims?: Record<string, unknown>; correlationId?: string },
  data: z.infer<typeof setupSchema>,
  deps?: { supabaseAdmin?: SupabaseClient<Database> },
): Promise<{ companyId: string }> {
  const correlationId = context.correlationId ?? createCorrelationId();
  const userId = context.userId;

  // Bloqueio em profundidade contra tentativa de injeção de tenant/usuário de terceiros
  const rawInput = (data ?? {}) as Record<string, unknown>;
  for (const forbiddenKey of ["companyId", "company_id", "userId", "user_id"]) {
    if (forbiddenKey in rawInput && rawInput[forbiddenKey] !== undefined) {
      const err = new Error(
        `Acesso negado: campo proibido (${forbiddenKey}) não pode ser informado no provisionamento da empresa.`,
      );
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: "tenant_isolation_guard",
        correlationId,
        httpStatus: 403,
        error: err,
        errorCode: "TENANT_OVERRIDE_FORBIDDEN",
      });
      throw err;
    }
  }

  if (!userId || !context.supabase) {
    const err = new Error("Unauthorized (TOKEN_MISSING): autenticação obrigatória para configurar empresa.");
    logStructuredAuthDiagnostic({
      operation: "setup_company",
      stage: "auth_context_check",
      correlationId,
      httpStatus: 401,
      error: err,
    });
    throw err;
  }

  if (context.supabase?.auth && typeof context.supabase.auth.getUser === "function") {
    await verifyRemoteSupabaseSession(context.supabase, userId, context.token, correlationId);
  }

  const inflight = inFlightCompanySetupByUser.get(userId);
  if (inflight) {
    return inflight;
  }

  const task = (async (): Promise<{ companyId: string }> => {
    const supabaseAdmin =
      deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

    const claimsObj = (context.claims ?? {}) as {
      email?: string | null;
      user_metadata?: { full_name?: string; name?: string; company_name?: string };
    };
    const meta = claimsObj.user_metadata ?? {};

    const resolvedCompanyName =
      (data?.companyName ?? "").trim() ||
      (typeof meta.company_name === "string" ? meta.company_name.trim() : "") ||
      "Minha marmitaria";

    const resolvedFullName =
      (data?.fullName ?? "").trim() ||
      (typeof meta.full_name === "string" ? meta.full_name.trim() : "") ||
      (typeof meta.name === "string" ? meta.name.trim() : "") ||
      claimsObj.email ||
      "Responsável";

    // Passo 1: Verifica existência do perfil do próprio usuário autenticado
    const existingProfile = await supabaseAdmin
      .from("profiles")
      .select("id, company_id")
      .eq("id", userId)
      .maybeSingle();

    if (existingProfile.error) {
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: "check_existing_profile",
        correlationId,
        httpStatus: 500,
        supabaseErrorCode: existingProfile.error.code ?? null,
        error: existingProfile.error,
        errorCode: "POSTGRES_ERROR",
      });
      throw new Error(
        `POSTGRES_ERROR: falha ao consultar perfil (${existingProfile.error.code ?? "DB_ERR"}).`,
      );
    }

    let companyId: string | null = null;

    // Passo 2: Se perfil existe e aponta para company_id, confirma se a empresa realmente existe
    if (existingProfile.data?.company_id) {
      const existingCompany = await supabaseAdmin
        .from("companies")
        .select("id")
        .eq("id", existingProfile.data.company_id)
        .maybeSingle();

      if (existingCompany.error) {
        logStructuredAuthDiagnostic({
          operation: "setup_company",
          stage: "check_existing_company",
          correlationId,
          httpStatus: 500,
          supabaseErrorCode: existingCompany.error.code ?? null,
          error: existingCompany.error,
          errorCode: "POSTGRES_ERROR",
        });
        throw new Error(
          `POSTGRES_ERROR: falha ao verificar empresa vinculada (${existingCompany.error.code ?? "DB_ERR"}).`,
        );
      }

      if (existingCompany.data?.id) {
        companyId = existingCompany.data.id;
      }
    }

    // Passo 3: Cria empresa apenas se o usuário ainda não possuir empresa válida
    if (!companyId) {
      const createdCompany = await supabaseAdmin
        .from("companies")
        .insert({ name: resolvedCompanyName })
        .select("id")
        .single();

      if (createdCompany.error || !createdCompany.data?.id) {
        logStructuredAuthDiagnostic({
          operation: "setup_company",
          stage: "insert_company",
          correlationId,
          httpStatus: 500,
          supabaseErrorCode: createdCompany.error?.code ?? null,
          error: createdCompany.error ?? new Error("empty company insert"),
          errorCode: "POSTGRES_ERROR",
        });
        throw new Error(
          `POSTGRES_ERROR: falha ao criar empresa (${createdCompany.error?.code ?? "DB_ERR"}).`,
        );
      }

      const newCompanyId = createdCompany.data.id;

      if (existingProfile.data) {
        // AF-11.8: Compare-And-Swap otimista para evitar empresas órfãs sob corrida entre instâncias independentes
        const prevCompanyId = existingProfile.data.company_id;
        const baseUpdate = supabaseAdmin
          .from("profiles")
          .update({ company_id: newCompanyId })
          .eq("id", userId);

        let updatedProfile: { data?: { company_id?: string | null } | null; error: { code?: string; message?: string } | null };
        if (prevCompanyId && typeof (baseUpdate as { eq?: unknown }).eq === "function") {
          const cond = (baseUpdate as { eq: (c: string, v: string) => { select?: (s: string) => { maybeSingle: () => PromiseLike<typeof updatedProfile> } } }).eq("company_id", prevCompanyId);
          updatedProfile = typeof cond.select === "function" ? await cond.select("company_id").maybeSingle() : await (cond as unknown as PromiseLike<typeof updatedProfile>);
        } else if (!prevCompanyId && typeof (baseUpdate as { is?: unknown }).is === "function") {
          const cond = (baseUpdate as { is: (c: string, v: null) => { select?: (s: string) => { maybeSingle: () => PromiseLike<typeof updatedProfile> } } }).is("company_id", null);
          updatedProfile = typeof cond.select === "function" ? await cond.select("company_id").maybeSingle() : await (cond as unknown as PromiseLike<typeof updatedProfile>);
        } else {
          updatedProfile = await (baseUpdate as unknown as PromiseLike<typeof updatedProfile>);
        }

        if (updatedProfile.error) {
          const cleanup = await safeCleanupLosingCompany(supabaseAdmin, newCompanyId, correlationId);
          logStructuredAuthDiagnostic({
            operation: "setup_company",
            stage: "repair_profile_company_link",
            correlationId,
            httpStatus: 500,
            supabaseErrorCode: updatedProfile.error.code ?? null,
            error: updatedProfile.error,
            errorCode: cleanup.deleted ? "POSTGRES_ERROR" : "ORPHAN_COMPANY_CLEANUP_FAILED",
          });
          throw new Error(
            cleanup.deleted
              ? `POSTGRES_ERROR: falha ao reparar vínculo de empresa no perfil (${updatedProfile.error.code ?? "DB_ERR"}).`
              : `ORPHAN_COMPANY_CLEANUP_FAILED: falha ao reparar vínculo no perfil (${updatedProfile.error.code ?? "DB_ERR"}) e falha ao remover empresa excedente (${cleanup.reason}).`,
          );
        }

        if (updatedProfile.data === null) {
          // Outra instância venceu a corrida de reparo -> remove empresa sobressalente com verificação rigorosa
          const cleanup = await safeCleanupLosingCompany(supabaseAdmin, newCompanyId, correlationId);
          if (
            cleanup.reason === "delete_failed" ||
            cleanup.reason === "check_profiles_error" ||
            cleanup.reason === "check_customers_error" ||
            cleanup.reason === "check_orders_error"
          ) {
            throw new Error(
              `ORPHAN_COMPANY_CLEANUP_FAILED: outra instância concluiu o vínculo, mas falhou a limpeza segura da empresa excedente (${cleanup.reason}: ${cleanup.error?.code ?? "DB_ERR"}).`,
            );
          }

          const winner = await supabaseAdmin
            .from("profiles")
            .select("company_id")
            .eq("id", userId)
            .maybeSingle();
          if (winner.error || !winner.data?.company_id) {
            throw new Error("POSTGRES_ERROR: falha ao reconciliar empresa vencedora após corrida concorrente.");
          }
          companyId = winner.data.company_id;
        } else {
          companyId = newCompanyId;
        }
      } else {
        // Usuário novo -> cria perfil vinculado à nova empresa
        const insertedProfile = await supabaseAdmin.from("profiles").insert({
          id: userId,
          company_id: newCompanyId,
          full_name: resolvedFullName,
          email: claimsObj.email ?? null,
        });

        if (insertedProfile.error) {
          const cleanup = await safeCleanupLosingCompany(supabaseAdmin, newCompanyId, correlationId);
          if (
            cleanup.reason === "delete_failed" ||
            cleanup.reason === "check_profiles_error" ||
            cleanup.reason === "check_customers_error" ||
            cleanup.reason === "check_orders_error"
          ) {
            throw new Error(
              `ORPHAN_COMPANY_CLEANUP_FAILED: falha ao vincular perfil (${insertedProfile.error.code ?? "DB_ERR"}) e falha ao remover empresa excedente (${cleanup.reason}: ${cleanup.error?.code ?? "DB_ERR"}).`,
            );
          }

          const retryExisting = await supabaseAdmin
            .from("profiles")
            .select("company_id")
            .eq("id", userId)
            .maybeSingle();

          if (!retryExisting.error && retryExisting.data?.company_id) {
            companyId = retryExisting.data.company_id;
          } else {
            logStructuredAuthDiagnostic({
              operation: "setup_company",
              stage: "insert_profile",
              correlationId,
              httpStatus: 500,
              supabaseErrorCode: insertedProfile.error.code ?? null,
              error: insertedProfile.error,
              errorCode: "POSTGRES_ERROR",
            });
            throw new Error(
              `POSTGRES_ERROR: falha ao vincular perfil (${insertedProfile.error.code ?? "DB_ERR"}).`,
            );
          }
        } else {
          companyId = newCompanyId;
        }
      }
    }

    // Passo 4: Verifica função administrativa do usuário (cria apenas se ausente; não duplica)
    const existingRole = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();

    if (existingRole.error) {
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: "check_user_role",
        correlationId,
        httpStatus: 500,
        supabaseErrorCode: existingRole.error.code ?? null,
        error: existingRole.error,
        errorCode: "POSTGRES_ERROR",
      });
      throw new Error(
        `POSTGRES_ERROR: falha ao consultar função administrativa (${existingRole.error.code ?? "DB_ERR"}).`,
      );
    }

    if (!existingRole.data) {
      const roleRes = await supabaseAdmin
        .from("user_roles")
        .insert({ user_id: userId, role: "admin" });
      if (roleRes.error && roleRes.error.code !== "23505") {
        logStructuredAuthDiagnostic({
          operation: "setup_company",
          stage: "insert_user_role",
          correlationId,
          httpStatus: 500,
          supabaseErrorCode: roleRes.error.code ?? null,
          error: roleRes.error,
          errorCode: "POSTGRES_ERROR",
        });
        throw new Error(
          `POSTGRES_ERROR: falha ao atribuir permissão administrativa (${roleRes.error.code ?? "DB_ERR"}).`,
        );
      }
    }

    // Passo 5: Verifica permissões financeiras do usuário na empresa (cria apenas se ausente; não sobrescreve)
    const existingPerm = await supabaseAdmin
      .from("financial_permissions")
      .select("can_classify")
      .eq("company_id", companyId)
      .eq("user_id", userId)
      .maybeSingle();

    if (existingPerm.error) {
      logStructuredAuthDiagnostic({
        operation: "setup_company",
        stage: "check_financial_permissions",
        correlationId,
        httpStatus: 500,
        supabaseErrorCode: existingPerm.error.code ?? null,
        error: existingPerm.error,
        errorCode: "POSTGRES_ERROR",
      });
      throw new Error(
        `POSTGRES_ERROR: falha ao consultar permissões financeiras (${existingPerm.error.code ?? "DB_ERR"}).`,
      );
    }

    if (!existingPerm.data) {
      const permRes = await supabaseAdmin
        .from("financial_permissions")
        .upsert(
          { company_id: companyId, user_id: userId, can_classify: true },
          { onConflict: "company_id,user_id" },
        );
      if (permRes.error) {
        logStructuredAuthDiagnostic({
          operation: "setup_company",
          stage: "upsert_financial_permissions",
          correlationId,
          httpStatus: 500,
          supabaseErrorCode: permRes.error.code ?? null,
          error: permRes.error,
          errorCode: "POSTGRES_ERROR",
        });
        throw new Error(
          `POSTGRES_ERROR: falha ao configurar permissões financeiras (${permRes.error.code ?? "DB_ERR"}).`,
        );
      }
    }

    return { companyId };
  })();

  inFlightCompanySetupByUser.set(userId, task);
  try {
    return await task;
  } finally {
    inFlightCompanySetupByUser.delete(userId);
  }
}

export async function executeInterpretMessage(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof parseSchema>,
  deps?: {
    supabaseAdmin?: SupabaseClient<Database>;
    processIncomingMessageImpl?: typeof import("./interpret.server").processIncomingMessage;
  },
) {
  requireWhatsAppQueue();
  const { companyId } = await authorizeCompanyOperatorOperation(context);

  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const processIncoming =
    deps?.processIncomingMessageImpl ??
    (await import("./interpret.server")).processIncomingMessage;

  return processIncoming(supabaseAdmin, companyId, {
    ...data,
    externalId: data.externalId ? `manual:${data.externalId}` : undefined,
  });
}

export async function executeRetryPendingMessages(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof retrySchema>,
  deps?: {
    supabaseAdmin?: SupabaseClient<Database>;
    drainWhatsAppQueueImpl?: typeof import("./whatsapp-webhook.server").drainWhatsAppQueue;
    rpcTimeoutMs?: number;
  },
): Promise<{ total: number; recovered: number; failed: number }> {
  requireWhatsAppQueue();
  const { companyId, userId } = await authorizeCompanyOperatorOperation(context);
  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const timeoutMs = Math.max(100, deps?.rpcTimeoutMs ?? 10_000);

  let prepRpc: {
    data: unknown;
    error: { code?: string; message?: string } | null;
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rpcPromise = supabaseAdmin.rpc("prepare_manual_whatsapp_retry", {
      _company_id: companyId,
      _message_id: data.messageId ?? null,
      _actor_id: userId,
      _max_manual_retries: MAX_MANUAL_RETRIES,
      _cooldown_seconds: MANUAL_RETRY_COOLDOWN_SECONDS,
    });

    prepRpc = await Promise.race([
      rpcPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              "Reprocessamento manual bloqueado: tempo limite excedido ao validar permissão e auditoria no banco.",
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    const msg =
      err instanceof Error && err.message
        ? err.message
        : "Reprocessamento manual bloqueado: falha de comunicação ao validar auditoria no banco.";
    throw new Error(msg);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const outcomeEval = evaluateManualRetryPreparationOutcome(prepRpc?.data, prepRpc?.error ?? null);
  if (!outcomeEval.allowed) {
    throw new Error(outcomeEval.errorMessage);
  }

  if (outcomeEval.updatedCount === 0) {
    return {
      total: 0,
      recovered: 0,
      failed: 0,
    };
  }

  const drainWhatsAppQueue =
    deps?.drainWhatsAppQueueImpl ??
    (await import("./whatsapp-webhook.server")).drainWhatsAppQueue;
  const workerId = `manual-retry:${userId}:${randomUUID()}`;
  const result = await drainWhatsAppQueue({
    companyId,
    ...(data.messageId ? { messageId: data.messageId } : {}),
    limit: 25,
    concurrency: 3,
    workerId,
    supabase: supabaseAdmin,
  });

  return {
    total: result.claimed,
    recovered: result.processed,
    failed: result.failed,
  };
}

export async function executeCoalescedRetryPendingMessages(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof retrySchema>,
): Promise<{ total: number; recovered: number; failed: number }> {
  requireWhatsAppQueue();
  const { companyId } = await authorizeCompanyOperatorOperation(context);

  const inflightKey = `${companyId}:${data.messageId ?? "batch"}`;
  const active = inFlightManualRetries.get(inflightKey);
  if (active) {
    return active;
  }

  const task = executeRetryPendingMessages(context, data);

  inFlightManualRetries.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inFlightManualRetries.delete(inflightKey);
  }
}

export async function executeUpdateCompanyPrices(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof updatePricesSchema>,
  deps?: { supabaseAdmin?: SupabaseClient<Database> },
): Promise<{ id: string; price_p: number; price_m: number; price_g: number }> {
  const { companyId } = await authorizeCompanyAdminOperation(context);
  const parsed = updatePricesSchema.parse(data);

  const clientRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{
        data: { id?: string; price_p?: number; price_m?: number; price_g?: number } | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof clientRpc === "function") {
    const rpcRes = await clientRpc.call(context.supabase, "update_company_prices", {
      _price_p: parsed.priceP,
      _price_m: parsed.priceM,
      _price_g: parsed.priceG,
    });
    if (!rpcRes.error && rpcRes.data && rpcRes.data.id === companyId) {
      return {
        id: companyId,
        price_p: Number(rpcRes.data.price_p ?? parsed.priceP),
        price_m: Number(rpcRes.data.price_m ?? parsed.priceM),
        price_g: Number(rpcRes.data.price_g ?? parsed.priceG),
      };
    }
    if (rpcRes.error && rpcRes.error.code !== "PGRST202" && rpcRes.error.code !== "42883") {
      throw new Error(
        rpcRes.error.message || "Permissão administrativa necessária para alterar os preços da empresa.",
      );
    }
  }

  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  const updated = await supabaseAdmin
    .from("companies")
    .update({
      price_p: Math.round(parsed.priceP * 100) / 100,
      price_m: Math.round(parsed.priceM * 100) / 100,
      price_g: Math.round(parsed.priceG * 100) / 100,
    })
    .eq("id", companyId)
    .select("id, price_p, price_m, price_g")
    .single();

  if (updated.error || !updated.data) {
    throw new Error(updated.error?.message || "Não foi possível atualizar os preços da empresa.");
  }

  return {
    id: updated.data.id,
    price_p: Number(updated.data.price_p),
    price_m: Number(updated.data.price_m ?? updated.data.price_p),
    price_g: Number(updated.data.price_g),
  };
}

export async function executeIgnoreWhatsAppMessage(
  context: CompanyOperatorAuthContext,
  data: { messageId: string },
): Promise<{ ignored: true; messageId: string }> {
  requireWhatsAppQueue();
  await authorizeCompanyOperatorOperation(context);
  const parsed = z.object({ messageId: z.string().uuid() }).strict().parse(data);

  const clientRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{
        data: boolean | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof clientRpc !== "function") {
    throw new Error("Operação indisponível: RPC ignore_whatsapp_message não configurada.");
  }

  const rpcRes = await clientRpc.call(context.supabase, "ignore_whatsapp_message", {
    _message_id: parsed.messageId,
  });

  if (rpcRes.error || rpcRes.data !== true) {
    throw new Error(
      rpcRes.error?.message ||
        "Não foi possível dispensar a mensagem (verifique se ela pertence à sua empresa e não possui pedido ou processamento ativo).",
    );
  }

  return { ignored: true, messageId: parsed.messageId };
}

export async function executeSaveCompanyCustomer(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof upsertCustomerSchema>,
  deps?: { supabaseAdmin?: SupabaseClient<Database> },
): Promise<{ id: string; company_id: string; name: string; phone: string }> {
  const { companyId } = await authorizeCompanyOperatorOperation(context);
  const parsed = upsertCustomerSchema.parse(data);
  const cleanPhone = normalizePhone(parsed.phone);

  if (!isValidNormalizedPhone(cleanPhone) || cleanPhone.length < 10) {
    throw new Error("Telefone inválido. Use DDD + número, ex.: 11987654321.");
  }

  const clientRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{
        data: { id?: string; company_id?: string; name?: string; phone?: string } | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof clientRpc === "function") {
    const rpcRes = await clientRpc.call(context.supabase, "upsert_company_customer", {
      _customer_id: parsed.id ?? null,
      _name: parsed.name.trim(),
      _phone: cleanPhone,
      _address: parsed.address?.trim() || null,
      _notes: parsed.notes?.trim() || null,
      _payment_cycle: parsed.payment_cycle,
    });

    if (!rpcRes.error && rpcRes.data && typeof rpcRes.data.id === "string") {
      if (rpcRes.data.company_id && rpcRes.data.company_id !== companyId) {
        throw new Error("Acesso negado: cliente pertence a outra empresa.");
      }
      return {
        id: rpcRes.data.id,
        company_id: companyId,
        name: rpcRes.data.name ?? parsed.name.trim(),
        phone: rpcRes.data.phone ?? cleanPhone,
      };
    }

    if (rpcRes.error && rpcRes.error.code !== "PGRST202" && rpcRes.error.code !== "42883") {
      if (rpcRes.error.code === "23505") {
        throw new Error("Já existe um cliente com esse telefone.");
      }
      throw new Error(rpcRes.error.message || "Não foi possível salvar o cliente.");
    }
  }

  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  if (parsed.id) {
    const existing = await supabaseAdmin
      .from("customers")
      .select("id, company_id, phone")
      .eq("id", parsed.id)
      .maybeSingle();

    if (existing.error || !existing.data || existing.data.company_id !== companyId) {
      throw new Error("Acesso negado: cliente não encontrado na sua empresa.");
    }

    const updated = await supabaseAdmin
      .from("customers")
      .update({
        name: parsed.name.trim(),
        phone: cleanPhone,
        address: parsed.address?.trim() || null,
        notes: parsed.notes?.trim() || null,
        payment_cycle: parsed.payment_cycle,
      })
      .eq("id", parsed.id)
      .eq("company_id", companyId)
      .select("id, company_id, name, phone")
      .single();

    if (updated.error || !updated.data) {
      if (updated.error?.code === "23505") {
        throw new Error("Já existe um cliente com esse telefone.");
      }
      throw new Error(updated.error?.message || "Não foi possível atualizar o cliente.");
    }
    return updated.data;
  }

  const inserted = await supabaseAdmin
    .from("customers")
    .insert({
      company_id: companyId,
      name: parsed.name.trim(),
      phone: cleanPhone,
      address: parsed.address?.trim() || null,
      notes: parsed.notes?.trim() || null,
      payment_cycle: parsed.payment_cycle,
    })
    .select("id, company_id, name, phone")
    .single();

  if (inserted.error || !inserted.data) {
    if (inserted.error?.code === "23505") {
      throw new Error("Já existe um cliente com esse telefone.");
    }
    throw new Error(inserted.error?.message || "Não foi possível cadastrar o cliente.");
  }

  return inserted.data;
}

export async function executeInspectCustomerLgpd(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof inspectLgpdSchema>,
): Promise<LgpdCustomerInspectionResult> {
  await authorizeCompanyAdminOperation(context);
  const parsed = inspectLgpdSchema.parse(data);

  const clientRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{
        data: LgpdCustomerInspectionResult | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof clientRpc !== "function") {
    throw new Error("Inspeção LGPD indisponível.");
  }

  const rpcRes = await clientRpc.call(context.supabase, "lgpd_inspect_customer", {
    _customer_id: parsed.customerId,
  });

  if (rpcRes.error || !rpcRes.data) {
    throw new Error(rpcRes.error?.message || "Não foi possível inspecionar a elegibilidade LGPD do cliente.");
  }

  return rpcRes.data;
}

export async function executeAnonymizeCustomerLgpd(
  context: CompanyOperatorAuthContext,
  data: z.infer<typeof anonymizeLgpdSchema>,
): Promise<LgpdCustomerAnonymizationResult> {
  await authorizeCompanyAdminOperation(context);
  const parsed = anonymizeLgpdSchema.parse(data);

  const expectedToken = `LGPD_CONFIRM_${parsed.customerId}`;
  if (parsed.confirmToken !== expectedToken) {
    throw new Error(
      `Token de confirmação explícita inválido. Digite exatamente: ${expectedToken}`,
    );
  }

  const clientRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{
        data: LgpdCustomerAnonymizationResult | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof clientRpc !== "function") {
    throw new Error("Anonimização LGPD indisponível.");
  }

  let rpcRes = await clientRpc.call(context.supabase, "lgpd_anonymize_customer", {
    _customer_id: parsed.customerId,
    _scope: parsed.scope,
    _confirm_token: parsed.confirmToken,
    _protocol: parsed.protocol,
  });

  if (rpcRes.error && (rpcRes.error.code === "PGRST202" || rpcRes.error.code === "42883")) {
    rpcRes = await clientRpc.call(context.supabase, "lgpd_anonymize_customer_pii", {
      _customer_id: parsed.customerId,
      _scope: parsed.scope,
      _confirm_token: parsed.confirmToken,
      _protocol: parsed.protocol,
    });
  }

  if (rpcRes.error || !rpcRes.data) {
    throw new Error(
      rpcRes.error?.message || "Não foi possível concluir a anonimização LGPD do cliente.",
    );
  }

  return rpcRes.data;
}
