import { requireWhatsAppQueue } from "./whatsapp-environment";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { verifyRemoteSupabaseSession } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";

export const WHATSAPP_INBOUND_ONLY = true as const;

/**
 * MISSÃO 12 (Regra de arquitetura somente-entrada):
 * O Marmita Connect opera estritamente como receptor e interpretador inteligente (WhatsApp -> Marmita Connect).
 * Qualquer tentativa de envio de mensagem ativa, resposta automática, confirmação ou chatbot de saída
 * é bloqueada explicitamente em tempo de execução.
 */
export function assertInboundOnlyWhatsAppPolicy(action = "send_outbound_message"): never {
  throw new Error(
    `WHATSAPP_OUTBOUND_DISABLED: operação "${action}" bloqueada pela política somente-entrada do Marmita Connect.`,
  );
}

export async function sendWhatsAppOutboundMessage(
  _params?: { companyId?: string; to?: string; text?: string },
): Promise<never> {
  return assertInboundOnlyWhatsAppPolicy("sendWhatsAppOutboundMessage");
}

const schema = z.object({
  phoneNumberId: z.string().trim().min(3).max(64),
  wabaId: z.string().trim().min(3).max(64).optional().default(""),
  connectionMode: z
    .enum(["cloud_api", "cloud_coexistence", "qr_bridge_inbound"])
    .optional()
    .default("cloud_api"),
  coexistenceEnabled: z.boolean().optional().default(false),
  providerInstanceId: z.string().trim().max(80).optional().default(""),
  displayPhoneNumber: z.string().trim().max(30).optional().default(""),
});

export type WhatsAppAuthContext = {
  supabase: SupabaseClient<Database>;
  userId: string;
  token?: string;
};

export async function authorizeWhatsAppAdminOperation(
  context: WhatsAppAuthContext | null | undefined,
): Promise<{ companyId: string; userId: string }> {
  requireWhatsAppQueue();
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

  if (profile.error || !profile.data?.company_id) {
    throw new Error("Empresa não encontrada.");
  }

  const companyId = profile.data.company_id;

  const maybeRpc = (
    context.supabase as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => PromiseLike<{ data: boolean | null; error: { code?: string; message?: string } | null }>;
    }
  ).rpc;

  if (typeof maybeRpc !== "function") {
    throw new Error("Permissão administrativa necessária para gerenciar a conexão do WhatsApp.");
  }

  let adminCheck: { data: boolean | null; error: { code?: string; message?: string } | null };
  try {
    adminCheck = await maybeRpc.call(context.supabase, "is_company_admin", {
      _company_id: companyId,
    });
  } catch {
    throw new Error("Permissão administrativa necessária para gerenciar a conexão do WhatsApp.");
  }

  if (adminCheck.error || adminCheck.data !== true) {
    throw new Error("Permissão administrativa necessária para gerenciar a conexão do WhatsApp.");
  }

  return { companyId, userId: context.userId };
}

export async function executeLinkWhatsAppNumber(
  context: WhatsAppAuthContext,
  data: z.input<typeof schema>,
  deps?: {
    supabaseAdmin?: SupabaseClient<Database>;
    fetchImpl?: typeof fetch;
    whatsappAccessToken?: string;
  },
) {
  const { companyId } = await authorizeWhatsAppAdminOperation(context);
  const parsed = schema.parse(data);
  const mode = parsed.connectionMode;
  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  let resolvedPhoneId = parsed.phoneNumberId.trim();
  let resolvedWabaId = parsed.wabaId.trim();
  let resolvedDisplayPhone: string | null = parsed.displayPhoneNumber.trim() || null;

  if (mode === "qr_bridge_inbound") {
    throw new Error("Use Conectar WhatsApp para parear por QR Code.");
  } else {
    if (!/^\d{5,32}$/.test(resolvedPhoneId) || !/^\d{5,32}$/.test(resolvedWabaId)) {
      throw new Error("Informe os IDs numéricos copiados do Meta Developers.");
    }

    const token = deps?.whatsappAccessToken ?? process.env["WHATSAPP_ACCESS_TOKEN"];
    if (!token) throw new Error("Integração com a Meta não configurada.");

    const fetchFn = deps?.fetchImpl ?? fetch;
    const res = await fetchFn(
      `https://graph.facebook.com/v21.0/${resolvedWabaId}/phone_numbers?fields=id,display_phone_number`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const body = (await res.json().catch(() => ({}))) as {
      data?: { id: string; display_phone_number?: string }[];
      error?: { code?: number };
    };
    if (!res.ok) {
      if (body.error?.code === 190) {
        throw new Error("O token de acesso da Meta expirou. Gere um token permanente e atualize-o.");
      }
      throw new Error("A Meta não confirmou esta conta do WhatsApp Business.");
    }
    const phone = body.data?.find((p) => p.id === resolvedPhoneId);
    if (!phone) {
      throw new Error("Este Phone Number ID não pertence à conta do WhatsApp Business informada.");
    }
    resolvedDisplayPhone = phone.display_phone_number ?? resolvedDisplayPhone;
  }

  const taken = await supabaseAdmin
    .from("whatsapp_connections")
    .select("company_id")
    .eq("phone_number_id", resolvedPhoneId)
    .maybeSingle();
  if (taken.data && taken.data.company_id !== companyId) {
    throw new Error("Este número já está vinculado a outra conta.");
  }

  const baseRow = {
    company_id: companyId,
    phone_number_id: resolvedPhoneId,
    whatsapp_business_account_id: resolvedWabaId,
    status: "ativo" as const,
    verified_at: new Date().toISOString(),
    display_phone_number: resolvedDisplayPhone,
  };

  let saved = await supabaseAdmin
    .from("whatsapp_connections")
    .upsert(
      {
        ...baseRow,
        connection_mode: mode,
        provider_instance_id: null,
        coexistence_enabled: mode === "cloud_coexistence" || Boolean(parsed.coexistenceEnabled),
      } as never,
      { onConflict: "company_id" },
    )
    .select("id, phone_number_id, whatsapp_business_account_id, status")
    .single();

  if (saved.error && /connection_mode|provider_instance_id|coexistence_enabled/i.test(saved.error.message)) {
    saved = await supabaseAdmin
      .from("whatsapp_connections")
      .upsert(baseRow, { onConflict: "company_id" })
      .select("id, phone_number_id, whatsapp_business_account_id, status")
      .single();
  }

  if (saved.error) {
    if (saved.error.code === "23505") {
      throw new Error("Este número já está vinculado a outra conta.");
    }
    throw new Error("Não foi possível salvar.");
  }

  await supabaseAdmin
    .from("companies")
    .update({ whatsapp_connected: true })
    .eq("id", companyId);

  return saved.data;
}

export async function executeDisconnectWhatsAppNumber(
  context: WhatsAppAuthContext,
  deps?: {
    supabaseAdmin?: SupabaseClient<Database>;
  },
) {
  const { companyId } = await authorizeWhatsAppAdminOperation(context);

  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  const updated = await supabaseAdmin
    .from("whatsapp_connections")
    .update({ status: "inativo" })
    .eq("company_id", companyId).neq("connection_mode", "qr_bridge_inbound").select("id").maybeSingle();

  if (updated.error || !updated.data) {
    throw new Error("Não foi possível desconectar o número do WhatsApp.");
  }

  await supabaseAdmin
    .from("companies")
    .update({ whatsapp_connected: false })
    .eq("id", companyId);

  return { companyId, status: "desconectado" as const };
}
