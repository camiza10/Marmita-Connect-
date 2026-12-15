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
export function assertInboundOnlyWhatsAppPolicy(
  action = "send_outbound_message",
): never {
  throw new Error(
    `WHATSAPP_OUTBOUND_DISABLED: operação "${action}" bloqueada pela política somente-entrada do Marmita Connect.`,
  );
}

export async function sendWhatsAppOutboundMessage(_params?: {
  companyId?: string;
  to?: string;
  text?: string;
}): Promise<never> {
  return assertInboundOnlyWhatsAppPolicy("sendWhatsAppOutboundMessage");
}

const schema = z.object({
  phoneNumberId: z.string().trim().max(32),
  wabaId: z.string().trim().min(3).max(64).optional().default(""),
  connectionMode: z
    .enum(["cloud_api", "cloud_coexistence"])
    .optional()
    .default("cloud_api"),
  coexistenceEnabled: z.boolean().optional().default(false),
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

  if (
    context.supabase.auth &&
    typeof context.supabase.auth.getUser === "function"
  ) {
    await verifyRemoteSupabaseSession(
      context.supabase,
      context.userId,
      context.token,
    );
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
      ) => PromiseLike<{
        data: boolean | null;
        error: { code?: string; message?: string } | null;
      }>;
    }
  ).rpc;

  if (typeof maybeRpc !== "function") {
    throw new Error(
      "Permissão administrativa necessária para gerenciar a conexão do WhatsApp.",
    );
  }

  let adminCheck: {
    data: boolean | null;
    error: { code?: string; message?: string } | null;
  };
  try {
    adminCheck = await maybeRpc.call(context.supabase, "is_company_admin", {
      _company_id: companyId,
    });
  } catch {
    throw new Error(
      "Permissão administrativa necessária para gerenciar a conexão do WhatsApp.",
    );
  }

  if (adminCheck.error || adminCheck.data !== true) {
    throw new Error(
      "Permissão administrativa necessária para gerenciar a conexão do WhatsApp.",
    );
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
    embeddedCompanyId?: string;
  },
) {
  const { companyId } = await authorizeWhatsAppAdminOperation(context);
  const parsed = schema.parse(data);
  const mode = parsed.connectionMode;
  const supabaseAdmin =
    deps?.supabaseAdmin ??
    (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  let resolvedPhoneId = parsed.phoneNumberId.trim();
  let resolvedWabaId = parsed.wabaId.trim();
  let resolvedDisplayPhone: string | null =
    parsed.displayPhoneNumber.trim() || null;

  const embedded = deps?.embeddedCompanyId !== undefined;
  if (embedded && deps?.embeddedCompanyId !== companyId)
    throw new Error("Empresa incorreta.");
  if (
    !/^\d{5,32}$/.test(resolvedWabaId) ||
    ((!embedded || resolvedPhoneId) && !/^\d{5,32}$/.test(resolvedPhoneId))
  )
    throw new Error("Identificadores do WhatsApp Business inválidos.");
  const token =
    deps?.whatsappAccessToken ?? process.env["WHATSAPP_ACCESS_TOKEN"];
  if (!token) throw new Error("Integração com a Meta não configurada.");
  const fetchFn = deps?.fetchImpl ?? fetch;
  const base = `https://graph.facebook.com/v25.0/${resolvedWabaId}`;
  const headers = { Authorization: `Bearer ${token}` };
  const fields = embedded
    ? "id,display_phone_number,is_on_biz_app"
    : "id,display_phone_number";
  let after: string | undefined;
  let matched:
    | { id: string; display_phone_number?: string; is_on_biz_app?: boolean }
    | undefined;
  const seen = new Set<string>();
  do {
    const params = new URLSearchParams({ fields, limit: "100" });
    if (after) params.set("after", after);
    const res = await fetchFn(base + "/phone_numbers?" + params, {
      headers,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(body.data))
      throw new Error("A Meta não confirmou o acesso aos números desta conta.");
    for (const phone of body.data) {
      if (
        !/^\d{5,32}$/.test(phone.id) ||
        (resolvedPhoneId && phone.id !== resolvedPhoneId)
      )
        continue;
      if (embedded && phone.is_on_biz_app !== true) continue;
      if (matched && matched.id !== phone.id)
        throw new Error("Selecione um único número no cadastro da Meta.");
      matched = phone;
    }
    if (matched && resolvedPhoneId) break;
    after = body.paging?.next ? body.paging.cursors?.after : undefined;
    if (body.paging?.next && (!after || seen.has(after)))
      throw new Error("Não foi possível confirmar todos os números.");
    if (after) seen.add(after);
  } while (after);
  if (!matched)
    throw new Error(
      "A Meta não confirmou um número elegível pertencente a esta conta.",
    );
  resolvedPhoneId = matched.id;
  resolvedDisplayPhone = matched.display_phone_number ?? null;
  if (embedded && !resolvedDisplayPhone)
    throw new Error("A Meta não confirmou o telefone comercial.");
  const taken = await supabaseAdmin
    .from("whatsapp_connections")
    .select("company_id")
    .eq("phone_number_id", resolvedPhoneId)
    .maybeSingle();
  if (taken.error)
    throw new Error("Não foi possível verificar o vínculo deste número.");
  if (taken.data && taken.data.company_id !== companyId) {
    throw new Error("Este número já está vinculado a outra conta.");
  }

  const current = embedded
    ? await supabaseAdmin
        .from("whatsapp_connections")
        .select("id,phone_number_id,status")
        .eq("company_id", companyId)
        .maybeSingle()
    : null;
  if (current?.error)
    throw new Error("Não foi possível verificar a conexão da marmitaria.");
  const old = current?.data;
  if (
    old &&
    old.status !== "inativo" &&
    old.phone_number_id !== resolvedPhoneId
  )
    throw new Error("Desvincule o número anterior antes de cadastrar outro.");
  if (embedded) {
    // O token da sessão de cadastro é descartado. O worker precisa de acesso permanente à mídia deste número.
    const asset = await fetchFn(
      `https://graph.facebook.com/v25.0/${resolvedPhoneId}?fields=id`,
      {
        headers: {
          Authorization: `Bearer ${process.env["WHATSAPP_ACCESS_TOKEN"]}`,
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!asset.ok || (await asset.json()).id !== resolvedPhoneId)
      throw new Error(
        "Conceda ao usuário do sistema da Meta acesso permanente a este número.",
      );
    const subscriptions = await fetchFn(base + "/subscribed_apps?limit=100", {
      headers,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const list = subscriptions.ok ? await subscriptions.json() : null;
    if (!Array.isArray(list?.data))
      throw new Error("Não foi possível verificar as inscrições desta conta.");
    const existing = list.data.find(
      (item: { whatsapp_business_api_data?: { id?: string } }) =>
        item.whatsapp_business_api_data?.id === process.env["WHATSAPP_APP_ID"],
    );
    if (
      existing?.override_callback_uri &&
      existing.override_callback_uri !==
        process.env["MARMITA_PUBLIC_ORIGIN"] +
          "/api/public/whatsapp/meta-webhook"
    )
      throw new Error(
        "Esta conta já envia eventos para outro ambiente. Confira a configuração na Meta.",
      );
    if (!existing) {
      if (list.paging?.next)
        throw new Error(
          "Confirme na Meta as inscrições existentes desta conta.",
        );
      const sub = await fetchFn(base + "/subscribed_apps", {
        method: "POST",
        headers,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!sub.ok || (await sub.json()).success !== true)
        throw new Error(
          "A Meta não confirmou a inscrição do aplicativo nos webhooks desta conta.",
        );
    }
  }

  const baseRow = {
    company_id: companyId,
    phone_number_id: resolvedPhoneId,
    whatsapp_business_account_id: resolvedWabaId,
    status: "ativo" as const,
    verified_at: new Date().toISOString(),
    display_phone_number: resolvedDisplayPhone,
  };

  const row = {
    ...baseRow,
    connection_mode: mode,
    provider_instance_id: null,
    coexistence_enabled:
      mode === "cloud_coexistence" || Boolean(parsed.coexistenceEnabled),
  };
  const table = supabaseAdmin.from("whatsapp_connections");
  const write = !embedded
    ? table.upsert(row, { onConflict: "company_id" })
    : old
      ? table
          .update(row)
          .eq("company_id", companyId)
          .eq("id", old.id)
          .eq("status", old.status)
          .eq("phone_number_id", old.phone_number_id)
      : table.insert(row);
  let saved = await write
    .select("id, phone_number_id, whatsapp_business_account_id, status")
    .single();
  if (
    !embedded &&
    saved.error &&
    /connection_mode|provider_instance_id|coexistence_enabled/i.test(
      saved.error.message,
    )
  ) {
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
    deps?.supabaseAdmin ??
    (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  const updated = await supabaseAdmin
    .from("whatsapp_connections")
    .update({ status: "inativo" })
    .eq("company_id", companyId)
    .select("id")
    .maybeSingle();

  if (updated.error || !updated.data) {
    throw new Error("Não foi possível desconectar o número do WhatsApp.");
  }

  await supabaseAdmin
    .from("companies")
    .update({ whatsapp_connected: false })
    .eq("id", companyId);

  return { companyId, status: "desconectado" as const };
}
