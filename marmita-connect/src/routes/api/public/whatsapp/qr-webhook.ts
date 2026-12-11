import { whatsAppQueueBlocked, sharedQueueMessage } from "@/lib/whatsapp-environment";
import { createFileRoute } from "@tanstack/react-router";
import { validCallback } from "@/lib/qr-identity.server";
import { normalizePhone } from "@/lib/format";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import {
  WEBHOOK_MAX_BODY_BYTES,
  checkWebhookRateLimitDistributed,
  evaluateWebhookEventTimestamp,
  extractTrustedClientIpKey,
  readLimitedRequestBody,
  triggerDurableQueueProcessing,
  type ExtractedMessage,
} from "./meta-webhook";

const contextSchema = z.object({
  stanzaId: z.string().optional(),
  quotedMessage: z.unknown().optional(),
  isForwarded: z.boolean().optional(),
  forwardingScore: z.number().optional(),
});

const qrWebhookPayloadSchema = z
  .object({
    event: z.string(),
    instance: z.string().trim().min(3).max(64),
    data: z
      .object({
        key: z
          .object({
            id: z.string().min(1).max(200),
            remoteJid: z.string().min(3).max(120),
            fromMe: z.boolean(),
            remoteJidAlt: z.string().optional(),
          })
          .optional(),
        contextInfo: contextSchema.nullish(),
        pushName: z.string().max(120).nullish(),
        messageTimestamp: z.union([z.number(), z.string()]).optional(),
        message: z
          .object({
            imageMessage: z
              .object({ caption: z.string().max(4096).optional() })
              .optional(),
            videoMessage: z
              .object({ caption: z.string().max(4096).optional() })
              .optional(),
            documentMessage: z
              .object({ caption: z.string().max(4096).optional() })
              .optional(),
            conversation: z.string().max(4096).optional(),
            extendedTextMessage: z
              .object({
                text: z.string().max(4096),
                contextInfo: contextSchema.optional(),
              })
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export function extractQrMessage(
  payload: z.infer<typeof qrWebhookPayloadSchema>,
  options?: { nowMs?: number; allowMissingTimestamp?: boolean },
): ExtractedMessage[] {
  if (payload.event.toLowerCase().replaceAll("_", ".") !== "messages.upsert") {
    return [];
  }
  const key = payload.data?.key;
  if (!key) {
    return [];
  }
  const jid = key.remoteJid.endsWith("@lid") ? key.remoteJidAlt : key.remoteJid;
  const phone = jid?.match(/^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/)?.[1];
  if (!phone) return [];
  const message = payload.data?.message;
  if (
    !message ||
    Object.keys(message).some(
      (k) =>
        ![
          "conversation",
          "extendedTextMessage",
          "messageContextInfo",
          "imageMessage",
          "videoMessage",
          "documentMessage",
        ].includes(k),
    )
  )
    return [];
  const rawText =
    payload.data?.message?.conversation ??
    payload.data?.message?.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.documentMessage?.caption ??
    "";
  const text = rawText.trim().slice(0, 2000);
  if (!text) return [];

  const rawTs =
    payload.data?.messageTimestamp !== undefined
      ? String(payload.data.messageTimestamp)
      : null;
  const freshness = evaluateWebhookEventTimestamp(rawTs, {
    nowMs: options?.nowMs ?? Date.now(),
    allowMissingTimestamp: options?.allowMissingTimestamp ?? true,
  });
  if (!freshness.accepted) return [];

  return [
    {
      messageId: `qr:${payload.instance}:${key.id}`,
      from: phone,
      profileName: payload.data?.pushName?.trim() || null,
      text,
      timestamp: rawTs,
      phoneNumberId: `qr:${payload.instance}`,
      wabaId: `qr:${payload.instance}`,
    },
  ];
}

export function extractQrInboundMessage(
  payload: z.infer<typeof qrWebhookPayloadSchema>,
) {
  return payload.data?.key?.fromMe ? [] : extractQrMessage(payload);
}

export async function handleQrWebhookPost(
  request: Request,
  deps?: {
    qrSecret?: string;
    nowMs?: number;
    env?: Record<string, string | undefined>;
    supabaseAdmin?: SupabaseClient<Database> | null;
    waitUntil?: ((promise: Promise<unknown>) => void) | null;
    enqueueMetaMessagesImpl?: typeof import("@/lib/whatsapp-webhook.server").enqueueMetaMessages;
    scheduleDrainWhatsAppQueueImpl?: typeof import("@/lib/whatsapp-webhook.server").scheduleDrainWhatsAppQueue;
  },
): Promise<Response> {
  const effectiveEnv = deps?.env ?? process.env;
  if (whatsAppQueueBlocked(effectiveEnv)) return new Response(sharedQueueMessage, { status: 503, headers: { "Cache-Control": "no-store" } });
  const secret =
    deps?.qrSecret ?? effectiveEnv["WHATSAPP_QR_WEBHOOK_SECRET"] ?? "";
  if (secret.length < 32) {
    return new Response("Ponte QR Code não configurada", { status: 503 });
  }

  const bodyRead = await readLimitedRequestBody(
    request,
    WEBHOOK_MAX_BODY_BYTES,
  );
  if (!bodyRead.ok) {
    return new Response("Payload inválido", { status: bodyRead.status });
  }

  let json: unknown;
  try {
    json = JSON.parse(bodyRead.raw);
  } catch {
    return new Response("JSON inválido", { status: 400 });
  }

  const envelope = z
    .object({ instance: z.string().max(64), event: z.string() })
    .safeParse(json);
  if (
    !envelope.success ||
    !validCallback(
      envelope.data.instance,
      request.headers.get("x-qr-webhook-secret"),
      secret,
    )
  ) {
    return new Response("Credencial inválida", { status: 401 });
  }
  const parsed = qrWebhookPayloadSchema.safeParse(json);
  if (!parsed.success) {
    return new Response("Evento inválido", { status: 400 });
  }

  const supabaseAdmin =
    deps?.supabaseAdmin !== undefined
      ? deps.supabaseAdmin
      : ((
          await import("@/integrations/supabase/client.server").catch(
            () => null,
          )
        )?.supabaseAdmin ?? null);

  const ipKey = extractTrustedClientIpKey(request, effectiveEnv, {
    verifiedScope: `qr:${parsed.data.instance}`,
  });
  const rate = await checkWebhookRateLimitDistributed(ipKey, {
    supabaseAdmin,
    nowMs: deps?.nowMs ?? Date.now(),
    env: effectiveEnv,
  });
  if (!rate.allowed) {
    return new Response("Too Many Requests", {
      status: rate.statusHttp ?? 429,
      headers: { "Retry-After": String(rate.retryAfterSeconds) },
    });
  }

  if (!supabaseAdmin)
    return new Response("Banco indisponível", { status: 503 });
  const payload = parsed.data;
  const conn = await supabaseAdmin
    .from("whatsapp_connections")
    .select("company_id, status, display_phone_number")
    .eq("provider_instance_id", payload.instance)
    .eq("connection_mode", "qr_bridge_inbound")
    .eq("phone_number_id", "qr:" + payload.instance)
    .maybeSingle();
  if (conn.error) return new Response("Tente novamente", { status: 503 });
  if (!conn.data || conn.data.status === "inativo") return new Response("ok");
  const event = payload.event.toLowerCase().replaceAll("_", ".");
  if (event === "connection.update" || conn.data.status !== "ativo") {
    const { syncQrConnection } = await import("@/lib/evolution.server");
    const current = await syncQrConnection(
      conn.data.company_id,
      payload.instance,
    );
    if (event === "connection.update") return new Response("ok");
    if (!current.active)
      return new Response("Conexão pendente", { status: 503 });
  }
  const [m] = extractQrMessage(payload, {
    nowMs: deps?.nowMs ?? Date.now(),
    allowMissingTimestamp: false,
  });
  if (!m) return new Response("ok");
  const queue = await import("@/lib/whatsapp-webhook.server");
  const scheduleDrainWhatsAppQueue =
    deps?.scheduleDrainWhatsAppQueueImpl ?? queue.scheduleDrainWhatsAppQueue;
  const opts = { nowMs: deps?.nowMs ?? Date.now(), throwOnAllFailed: false };
  const own = payload.data?.key?.fromMe === true;
  const contexts = [
    payload.data?.contextInfo,
    payload.data?.message?.extendedTextMessage?.contextInfo,
  ];
  const forwarded = contexts.some(
    (ctx) => ctx?.isForwarded || Boolean(ctx?.forwardingScore),
  );
  const quoted = contexts.some((ctx) => ctx?.quotedMessage || ctx?.stanzaId);
  const plainText = !!(
    payload.data?.message?.conversation ||
    payload.data?.message?.extendedTextMessage?.text
  );
  const command =
    plainText && (m.text === "OK" || m.text === "OKK") && !quoted && !forwarded;
  if (own && !command) {
    const inserted = await supabaseAdmin.from("whatsapp_messages").insert({
      company_id: conn.data.company_id,
      phone: normalizePhone(m.from),
      phone_number_id: m.phoneNumberId,
      direction: "outbound",
      source: "qr_context",
      status: "ignorado",
      body: m.text,
      message_uid: "context:" + m.messageId,
      received_at: new Date(Number(m.timestamp) * 1000).toISOString(),
    });
    if (inserted.error && inserted.error.code !== "23505")
      return new Response("Tente novamente", { status: 503 });
    return new Response("ok");
  }
  const enqueued = own
    ? await queue.enqueueMetaBusinessEchoes(
        [
          {
            ...m,
            from: conn.data.display_phone_number ?? "",
            to: m.from,
            quoted,
            forwarded,
            standalone: true,
          },
        ],
        supabaseAdmin,
        opts,
      )
    : await (deps?.enqueueMetaMessagesImpl ?? queue.enqueueMetaMessages)(
        [m],
        supabaseAdmin,
        opts,
      );
  if (enqueued.failedIds.length)
    return new Response("Tente novamente", { status: 503 });

  if (enqueued.enqueuedIds.length > 0) {
    await triggerDurableQueueProcessing(scheduleDrainWhatsAppQueue, {
      request,
      waitUntil: deps?.waitUntil ?? null,
      limit: 15,
      concurrency: 3,
    });
  }

  return new Response("ok", { status: 200 });
}

export const Route = createFileRoute("/api/public/whatsapp/qr-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => handleQrWebhookPost(request),
    },
  },
});
