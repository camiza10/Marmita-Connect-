import { randomUUID } from "node:crypto";
import { supabaseAdmin as db } from "@/integrations/supabase/client.server";
import {
  authorizeWhatsAppAdminOperation,
  type WhatsAppAuthContext,
} from "./whatsapp.server";
import { verifyPreviewCallback } from "./whatsapp-environment";
import { instanceKey } from "./qr-identity.server";

function origin(key: string) {
  const url = new URL(process.env[key] || "https://invalid.invalid");
  if (
    !process.env[key] ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/"
  ) {
    throw new Error("Configure uma origem HTTPS válida para " + key);
  }
  return url.origin;
}

type Endpoint =
  "create" | "connect" | "connectionState" | "fetchInstances" | "delete";
async function provider(
  endpoint: Endpoint,
  name: string,
  body?: object,
  inventory = false,
) {
  const path =
    endpoint === "create"
      ? "create"
      : endpoint === "fetchInstances"
        ? "fetchInstances?instanceName=" + encodeURIComponent(name)
        : endpoint + "/" + encodeURIComponent(name);
  const token =
    endpoint === "create" || (inventory && endpoint === "fetchInstances")
      ? process.env["EVOLUTION_API_KEY"]
      : instanceKey(name, "session");
  if (!token)
    throw new Error("Configure a chave da Evolution API no servidor.");
  const response = await fetch(
    origin("EVOLUTION_API_URL") + "/instance/" + path,
    {
      method:
        endpoint === "create"
          ? "POST"
          : endpoint === "delete"
            ? "DELETE"
            : "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      headers: { apikey: token, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(
      "Evolution API indisponível ou acesso recusado (" +
        response.status +
        ").",
    );
  return response.json();
}

async function connection(name: string, inventory = false) {
  // A listagem usa a chave exclusiva da instância. Nunca devolva seu conteúdo ao navegador.
  const list = await provider("fetchInstances", name, undefined, inventory);
  if (list !== null && !Array.isArray(list))
    throw new Error("Formato de instância incompatível.");
  return (
    list as
      { name: string; connectionStatus: string; ownerJid?: string }[] | null
  )?.find((i) => i.name === name);
}

export async function syncQrConnection(companyId: string, name: string) {
  // Estado do socket e identidade persistida são verificados separadamente.
  const state = await provider("connectionState", name);
  const open =
    state?.instance?.instanceName === name && state.instance.state === "open";
  const instance = open ? await connection(name) : null;
  const phone =
    instance?.ownerJid?.match(/^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/)?.[1] ??
    null;
  const active = instance?.connectionStatus === "open" && !!phone;
  const result = await db
    .from("whatsapp_connections")
    .update({
      status: active ? "ativo" : "pendente",
      display_phone_number: active ? phone : null,
      verified_at: active ? new Date().toISOString() : null,
    })
    .eq("company_id", companyId)
    .eq("provider_instance_id", name)
    .neq("status", "inativo")
    .select("id")
    .maybeSingle();
  if (result.error) throw new Error("Falha ao sincronizar a conexão.");
  return {
    active: active && !!result.data,
    phone: result.data && active ? phone : null,
  };
}

export async function manageQr(
  context: WhatsAppAuthContext,
  action: "connect" | "status" | "refresh" | "disconnect",
) {
  const { companyId } = await authorizeWhatsAppAdminOperation(context);
  if (action === "connect") {
    verifyPreviewCallback(origin("MARMITA_PUBLIC_ORIGIN"));
    origin("EVOLUTION_API_URL");
    if (!process.env["EVOLUTION_API_KEY"]?.trim())
      throw new Error("Configure a chave da Evolution API no servidor.");
    if ((process.env["WHATSAPP_QR_WEBHOOK_SECRET"]?.length ?? 0) < 32)
      throw new Error("Configure o segredo da ponte QR (mínimo de 32 caracteres).");
  }
  const read = await db
    .from("whatsapp_connections")
    .select("*")
    .eq("company_id", companyId)
    .maybeSingle();
  if (read.error) throw new Error("Falha ao consultar a conexão.");
  const old = read.data;
  let name = old?.provider_instance_id;
  if (
    old?.connection_mode !== "qr_bridge_inbound" ||
    old.status === "inativo" ||
    !name
  ) {
    if (action !== "connect")
      return { state: "offline", qr: null, phone: null };
    if (old && old.status !== "inativo")
      throw new Error("Desconecte a integração atual antes de parear.");
    name = "mc-" + randomUUID();
    const row = {
      company_id: companyId,
      provider_instance_id: name,
      connection_mode: "qr_bridge_inbound",
      phone_number_id: "qr:" + name,
      whatsapp_business_account_id: "qr:" + name,
      status: "pendente",
      verified_at: null,
      display_phone_number: null,
      coexistence_enabled: false,
    };
    const saved = old
      ? await db
          .from("whatsapp_connections")
          .update(row)
          .eq("id", old.id)
          .eq("status", "inativo")
          .select("id")
          .maybeSingle()
      : await db.from("whatsapp_connections").insert(row).select("id").single();
    if (saved.error || !saved.data)
      throw new Error("Conexão alterada por outra sessão. Atualize a página.");
  }
  if (action === "disconnect") {
    // Encerrar a sessão antes de permitir um novo nome. Uma falha permite repetir a operação.
    if (await connection(name, true)) await provider("delete", name);
    const updated = await db
      .from("whatsapp_connections")
      .update({
        status: "inativo",
        verified_at: null,
        display_phone_number: null,
      })
      .eq("company_id", companyId)
      .eq("provider_instance_id", name);
    if (updated.error) throw new Error("Tente desconectar novamente.");
    return { state: "offline", qr: null, phone: null };
  }
  if (action === "connect" && !(await connection(name, true))) {
    // Na primeira criação a chave individual ainda não é reconhecida pelo provedor.
    const callback =
      origin("MARMITA_PUBLIC_ORIGIN") + "/api/public/whatsapp/qr-webhook";
    try {
      const created = await provider("create", name, {
        instanceName: name,
        token: instanceKey(name, "session"),
        integration: "WHATSAPP-BAILEYS",
        qrcode: false,
        readMessages: false,
        readStatus: false,
        alwaysOnline: false,
        groupsIgnore: true,
        syncFullHistory: false,
        rejectCall: false,
        webhook: {
          enabled: true,
          url: callback,
          byEvents: false,
          base64: false,
          headers: { "x-qr-webhook-secret": instanceKey(name, "callback") },
          events: ["MESSAGES_UPSERT", "CONNECTION_UPDATE"],
        },
      });
      if (!created) throw new Error("Rota de criação indisponível.");
    } catch (e) {
      // Retomar criação anterior somente com a chave individual válida.
      if (!(await connection(name).catch(() => null))) throw e;
    }
  }
  const { active, phone } = await syncQrConnection(companyId, name);
  if (active) return { state: "connected", qr: null, phone };
  if (action === "status") return { state: "pending", qr: null, phone: null };
  const pairing = await provider("connect", name);
  if (!pairing || pairing.error)
    throw new Error(
      "A ponte não conseguiu iniciar o pareamento. Tente reconectar.",
    );
  const qr = pairing.base64 ?? pairing.qrcode?.base64;
  if (
    typeof qr !== "string" ||
    qr.length > 250000 ||
    !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(qr)
  ) {
    return { state: "pending", qr: null, phone: null };
  }
  return { state: "pairing", qr, phone: null };
}
