import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac, webcrypto } from "node:crypto";
if (!globalThis.crypto) (globalThis as unknown as { crypto: Crypto }).crypto = webcrypto as unknown as Crypto;
import {
  extractMessages,
  handleMetaWebhookPost,
  resetWebhookRateLimiterForTest,
} from "../routes/api/public/whatsapp/meta-webhook";
import {
  extractQrInboundMessage,
  handleQrWebhookPost,
} from "../routes/api/public/whatsapp/qr-webhook";
import {
  assertInboundOnlyWhatsAppPolicy,
  sendWhatsAppOutboundMessage,
  WHATSAPP_INBOUND_ONLY,
} from "./whatsapp.server";
import { processIncomingMessage } from "./interpret.server";
import {
  DASHBOARD_SYNC_QUERY_KEYS,
  REALTIME_POLLING_INTERVAL_MS,
  invalidateOperationalQueries,
} from "./queries";

const APP_SECRET = "meta_app_secret_m12_test_key_2026";
const QR_SECRET = "qr_webhook_secret_m12_test_key_2026";

function signMeta(raw: string): string {
  return "sha256=" + createHmac("sha256", APP_SECRET).update(raw).digest("hex");
}

function createInMemoryMarmitaDb(opts?: {
  companyAId?: string;
  companyBId?: string;
  menuItems?: Array<{
    id: string;
    company_id: string;
    name: string;
    category: "marmita" | "bebida" | "adicional" | "outro";
    size: "P" | "M" | "G" | null;
    price: number;
    active: boolean;
  }>;
}) {
  const companyA = opts?.companyAId ?? "11111111-1111-4111-8111-111111111111";
  const companyB = opts?.companyBId ?? "22222222-2222-4222-8222-222222222222";
  const connections = new Map<string, string>([
    ["990011223344", companyA],
    ["880011223344", companyB],
  ]);
  const menuItems = opts?.menuItems ?? [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      company_id: companyA,
      name: "Coca-Cola",
      category: "bebida",
      size: null,
      price: 7.5,
      active: true,
    },
  ];
  const customers: Array<{ id: string; company_id: string; name: string; phone: string }> = [];
  const messages: Array<Record<string, unknown>> = [];
  const orders: Array<Record<string, unknown>> = [];
  let seq = 0;

  const supabase = {
    from: (table: string) => {
      if (table === "whatsapp_connections") {
        return {
          select: () => ({
            eq: (_c: string, pid: string) => ({
              eq: () => ({
                maybeSingle: async () => {
                  const cid = connections.get(pid);
                  return { data: cid ? { company_id: cid } : null, error: null };
                },
              }),
            }),
          }),
        };
      }
      if (table === "menu_items") {
        return {
          select: () => ({
            eq: (_c1: string, cid: string) => ({
              eq: () =>
                Promise.resolve({
                  data: menuItems.filter((m) => m.company_id === cid && m.active),
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === "customers") {
        return {
          select: () => ({
            eq: (_c: string, cid: string) =>
              Promise.resolve({
                data: customers.filter((c) => c.company_id === cid),
                error: null,
              }),
          }),
          insert: (row: { company_id: string; phone: string; name: string }) => ({
            select: () => ({
              single: async () => {
                const existing = customers.find(
                  (c) => c.company_id === row.company_id && c.phone === row.phone,
                );
                if (existing) {
                  return { data: null, error: { code: "23505", message: "duplicate key" } };
                }
                seq += 1;
                const created = {
                  id: `cccccccc-cccc-4ccc-8ccc-${String(seq).padStart(12, "0")}`,
                  ...row,
                };
                customers.push(created);
                return { data: created, error: null };
              },
            }),
          }),
        };
      }
      if (table === "whatsapp_messages") {
        return {
          select: (columns: string) => {
            if (columns === "direction, body") {
              let rows = [...messages];
              const query = {
                eq(k:string, v:string){rows=rows.filter(r=>r[k]===v);return query;},
                gte(k:string, v:string){rows=rows.filter(r=>String(r[k])>=v);return query;},
                lt(k:string, v:string){rows=rows.filter(r=>String(r[k])<v);return query;},
                order(){rows.sort((a,b)=>String(b["received_at"]).localeCompare(String(a["received_at"])));return query;},
                limit(n:number){return Promise.resolve({data:rows.slice(0,n),error:null});},
              };
              return query;
            }
            return ({
            eq: (_c1: string, cid: string) => ({
              eq: (_c2: string, uid: string) => ({
                maybeSingle: async () => {
                  const found =
                    messages.find((m) => m["company_id"] === cid && m["message_uid"] === uid) ?? null;
                  return { data: found, error: null };
                },
              }),
            }),
          }); },
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                seq += 1;
                const rec = { id: `mmmmmmmm-mmmm-4mmm-8mmm-${String(seq).padStart(12, "0")}`, ...row };
                messages.push(rec);
                return { data: { id: rec.id }, error: null };
              },
            }),
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (_c: string, id: string) => {
              const target = messages.find((m) => m["id"] === id);
              if (target) Object.assign(target, patch);
              return { error: null };
            },
          }),
        };
      }
      if (table === "orders") {
        return {
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                seq += 1;
                const ord = { id: `oooooooo-oooo-4ooo-8ooo-${String(seq).padStart(12, "0")}`, ...row };
                orders.push(ord);
                return { data: { id: ord.id }, error: null };
              },
            }),
          }),
        };
      }
      return {};
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === "check_whatsapp_webhook_rate_limit") {
        return { data: { allowed: true, remaining: 99, retry_after_seconds: 0 }, error: null };
      }
      if (fn === "find_customer_by_phone") {
        const hit = customers.find(
          (c) => c.company_id === args["_company_id"] && c.phone === args["_phone"],
        );
        return { data: hit ? [hit] : [], error: null };
      }
      if (fn === "get_or_create_customer_by_phone") {
        let hit = customers.find(
          (c) => c.company_id === args["_company_id"] && c.phone === args["_phone"],
        );
        if (!hit) {
          seq += 1;
          hit = {
            id: `cccccccc-cccc-4ccc-8ccc-${String(seq).padStart(12, "0")}`,
            company_id: String(args["_company_id"]),
            phone: String(args["_phone"]),
            name: String(args["_name"]),
          };
          customers.push(hit);
        }
        return { data: [hit], error: null };
      }
      if (fn === "complete_whatsapp_message_order") {
        seq += 1;
        const ordId = `oooooooo-oooo-4ooo-8ooo-${String(seq).padStart(12, "0")}`;
        const parsed = (args["_parsed"] ?? {}) as Record<string, unknown>;
        orders.push({
          id: ordId,
          company_id: args["_company_id"],
          customer_id: args["_customer_id"],
          qty_p: args["_qty_p"],
          qty_m: args["_qty_m"],
          qty_g: args["_qty_g"],
          order_date: args["_order_date"],
          source: args["_source"] ?? "mensagem",
          financial_state: "aguardando_classificacao",
          paid: false,
          notes: parsed["observacoes"] ?? null,
          items_json: parsed["itens_identificados"] ?? null,
          delivery_address: parsed["entrega"] ?? null,
        });
        const msg = messages.find((m) => m["id"] === args["_message_id"]);
        if (msg) {
          msg["status"] = "registrado";
          msg["order_id"] = ordId;
          msg["parsed"] = parsed;
        }
        return { data: ordId, error: null };
      }
      return { data: null, error: { code: "PGRST202", message: "not implemented in mock" } };
    },
  };

  return { supabase: supabase as never, companyA, companyB, connections, customers, messages, orders };
}

describe("Missão 12 — WhatsApp Receptor Inteligente + Integração com Dashboard", () => {
  const prevGeminiKey = process.env["GEMINI_API_KEY"];
  const prevFetch = globalThis.fetch;

  beforeEach(() => {
    resetWebhookRateLimiterForTest();
    process.env["GEMINI_API_KEY"] = "test-gemini-key-m12";
  });

  afterEach(() => {
    globalThis.fetch = prevFetch;
    if (prevGeminiKey === undefined) delete process.env["GEMINI_API_KEY"];
    else process.env["GEMINI_API_KEY"] = prevGeminiKey;
  });

  it("QR envia ao Gemini somente o contexto anterior da mesma empresa, instância e conversa", async () => {
    const db=createInMemoryMarmitaDb();
    const row={company_id:db.companyA,phone:"11987654321",phone_number_id:"qr:loja-a",
      direction:"outbound",received_at:"2026-12-07T12:00:00Z",body:"Especial de segunda: frango"};
    db.messages.push(row,{...row,company_id:db.companyB,body:"outro restaurante"},
      {...row,phone:"11911112222",body:"outro cliente"},{...row,phone_number_id:"qr:antiga",body:"outra sessão"},
      {...row,received_at:"2026-12-07T14:00:00Z",body:"mensagem futura"});
    let prompt="";
    globalThis.fetch=async (_url,init)=>{
      prompt=String(init?.body);
      return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({eh_pedido:false})}]}}]});
    };
    await processIncomingMessage(db.supabase,db.companyA,{phone:row.phone,body:"Ainda tem o especial?",externalId:"wa:qr:loja-a:2"},
      {phone_number_id:row.phone_number_id,received_at:"2026-12-07T13:00:00Z"});
    expect(prompt).toContain(row.body);
    expect(prompt).toContain("Ainda tem o especial?");
    for(const other of ["outro restaurante","outro cliente","outra sessão","mensagem futura"])expect(prompt).not.toContain(other);
  });

  it("liga o complemento de quantidade ao pedido iniciado em outra mensagem", async () => {
    const db = createInMemoryMarmitaDb();
    const phone = "11987654321", instance = "qr:loja";
    const meta = { phone_number_id:instance, received_at:"2026-12-07T13:00:00Z" };
    const base = { company_id:db.companyA,phone,phone_number_id:instance };
    db.messages.push({...base,body:"Hoje tem frango especial",direction:"outbound",received_at:"2026-12-07T12:00:00Z"});
    const fragment = "Quero o especial de frango";
    globalThis.fetch = async () => Response.json({candidates:[{content:{parts:[{text:JSON.stringify({eh_pedido:false})}]}}]});
    await processIncomingMessage(db.supabase,db.companyA,{phone,body:fragment,externalId:"wa:qr:loja:01"},meta);
    expect(db.orders).toHaveLength(0);
    db.messages.push({...base,body:fragment,direction:"inbound",received_at:meta.received_at});
    let prompt = "";
    globalThis.fetch = async (_url, init) => {
      prompt = String(init?.body);
      return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({eh_pedido:true,nome:"Carlos",qtd_p:0,qtd_m:2,qtd_g:0,ambiguidade:false})}]}}]});
    };
    const result = await processIncomingMessage(db.supabase,db.companyA,{phone,body:"Duas médias",externalId:"wa:qr:loja:02"},
      {...meta,received_at:"2026-12-07T13:05:00Z"});
    expect(prompt).toContain(fragment);
    expect(prompt).toContain("Hoje tem frango especial");
    expect(result.financialState).toBe("aguardando_classificacao");
    expect(db.orders).toHaveLength(1);
    expect(db.orders[0]?.["qty_m"]).toBe(2);
  });

  it("1 & 2. Recebe mensagem pelo webhook Meta (texto e áudio) e identifica corretamente a empresa", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const metaPayload = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1234567890",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "990011223344" },
                contacts: [{ wa_id: "5511988887766", profile: { name: "Carlos Silva" } }],
                messages: [
                  {
                    id: "wamid.text.01",
                    from: "5511988887766",
                    timestamp: String(nowSec),
                    type: "text",
                    text: { body: "Boa tarde, quero duas marmitas médias de frango, uma sem cebola, e uma coca." },
                  },
                  {
                    id: "wamid.audio.02",
                    from: "5511988887766",
                    timestamp: String(nowSec),
                    type: "audio",
                    audio: { id: "media_audio_999", mime_type: "audio/ogg; codecs=opus", voice: true },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const extracted = extractMessages(metaPayload);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]!.phoneNumberId).toBe("990011223344");
    expect(extracted[0]!.profileName).toBe("Carlos Silva");
    expect(extracted[1]!.text).toContain("[AUDIO_META:media_audio_999|audio/ogg");

    const enqueuedBatches: unknown[] = [];
    const raw = JSON.stringify(metaPayload);
    const res = await handleMetaWebhookPost(
      new Request("https://marmita.test/api/public/whatsapp/meta-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signMeta(raw),
        },
        body: raw,
      }),
      {
        appSecret: APP_SECRET,
        supabaseAdmin: createInMemoryMarmitaDb().supabase,
        enqueueMetaMessagesImpl: (async (msgs: import("./whatsapp-webhook.server").IncomingWhatsAppMessage[]) => {
          enqueuedBatches.push(...msgs);
          return { enqueuedIds: ["m1", "m2"], skippedIds: [], failedIds: [], errors: [] };
        }) as never,
        enqueueMetaBusinessEchoesImpl: (async () => ({
          enqueuedIds: [],
          skippedIds: [],
          failedIds: [],
          errors: [],
        })) as never,
        scheduleDrainWhatsAppQueueImpl: (async () => ({
          claimed: 2,
          processed: 2,
          failed: 0,
          workerId: "w-m12",
        })) as never,
      },
    );
    expect(res.status).toBe(200);
    expect(enqueuedBatches).toHaveLength(2);
  });

  it("3, 4, 5 & 12. Interpreta pelo Gemini com cardápio real, cria pedido preservando regras financeiras OK/OKK", async () => {
    const db = createInMemoryMarmitaDb();
    let capturedGeminiPrompt = "";

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedGeminiPrompt = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      eh_pedido: true,
                      nome: "Carlos",
                      qtd_p: 0,
                      qtd_m: 2,
                      qtd_g: 0,
                      data: "2026-12-07",
                      observacoes: "uma sem cebola",
                      entrega: null,
                      ambiguidade: false,
                      itens_identificados: [
                        {
                          nome_produto: "Marmita de Frango",
                          categoria: "marmita",
                          tamanho: "M",
                          quantidade: 2,
                          observacao: "uma sem cebola",
                        },
                        {
                          nome_produto: "Coca-Cola",
                          categoria: "bebida",
                          tamanho: null,
                          quantidade: 1,
                          observacao: null,
                        },
                      ],
                      motivo: null,
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await processIncomingMessage(
      db.supabase,
      db.companyA,
      {
        phone: "5511988887766",
        body: "Boa tarde, quero duas marmitas médias de frango, uma sem cebola, e uma coca.",
        externalId: "meta:wamid.test.order.01",
      },
      { profile_name: "Carlos Silva" },
    );

    expect(capturedGeminiPrompt).toContain("Coca-Cola");
    expect(result.status).toBe("registrado");
    expect(result.financialState).toBe("aguardando_classificacao");
    expect(result.orderId).toBeDefined();
    expect(db.orders).toHaveLength(1);
    const createdOrder = db.orders[0]!;
    expect(createdOrder["company_id"]).toBe(db.companyA);
    expect(createdOrder["source"]).toBe("mensagem");
    expect(createdOrder["qty_m"]).toBe(2);
    expect(createdOrder["financial_state"]).toBe("aguardando_classificacao");
    expect(createdOrder["paid"]).toBe(false);
    expect(String(createdOrder["notes"])).toContain("sem cebola");
  });

  it("6. Atualização automática do dashboard invalida todas as queries operacionais e possui intervalo de polling", () => {
    expect(REALTIME_POLLING_INTERVAL_MS).toBeGreaterThan(0);
    expect(REALTIME_POLLING_INTERVAL_MS).toBeLessThanOrEqual(30_000);

    const invalidated: string[] = [];
    const fakeQc = {
      invalidateQueries: (opts: { queryKey: string[] }) => {
        invalidated.push(opts.queryKey[0]!);
      },
    };
    invalidateOperationalQueries(fakeQc as never);
    for (const key of DASHBOARD_SYNC_QUERY_KEYS) {
      expect(invalidated).toContain(key[0]);
    }
  });

  it("7. Previne duplicidade de pedidos para a mesma mensagem (idempotência por message_uid)", async () => {
    const db = createInMemoryMarmitaDb();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      eh_pedido: true,
                      nome: "Ana",
                      qtd_p: 1,
                      qtd_m: 0,
                      qtd_g: 0,
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch;

    const r1 = await processIncomingMessage(db.supabase, db.companyA, {
      phone: "11977776666",
      body: "1 marmita P",
      externalId: "meta:wamid.dup.1",
    });
    const r2 = await processIncomingMessage(db.supabase, db.companyA, {
      phone: "11977776666",
      body: "1 marmita P",
      externalId: "meta:wamid.dup.1",
    });

    expect(r1.duplicate).toBe(false);
    expect(r2.duplicate).toBe(true);
    expect(db.orders).toHaveLength(1);
  });

  it("8. Encaminha para revisão mensagens ambíguas ou com produtos não cadastrados no cardápio", async () => {
    const db = createInMemoryMarmitaDb({ menuItems: [] });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      eh_pedido: true,
                      nome: "Pedro",
                      qtd_p: 0,
                      qtd_m: 1,
                      qtd_g: 0,
                      itens_identificados: [
                        {
                          nome_produto: "Suco de Maracujá Inexistente",
                          categoria: "bebida",
                          quantidade: 1,
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch;

    const res = await processIncomingMessage(db.supabase, db.companyA, {
      phone: "11966665555",
      body: "Quero 1 média e 1 suco de maracujá",
      externalId: "meta:wamid.unreg.1",
    });

    expect(res.status).toBe("revisar");
    expect(res.orderId).toBeNull();
    expect(db.orders).toHaveLength(0);
    expect(String(res.parsed?.motivo ?? "")).toContain("não encontrado no cardápio");
  });

  it("9. Falha do Gemini salva mensagem em estado 'erro' para reprocessamento na fila", async () => {
    const db = createInMemoryMarmitaDb();
    globalThis.fetch = (async () =>
      new Response("upstream unavailable", { status: 503 })) as typeof fetch;

    let failed = false;
    try {
      await processIncomingMessage(db.supabase, db.companyA, {
        phone: "11955554444",
        body: "2 marmitas G",
        externalId: "meta:wamid.err.1",
      });
    } catch {
      failed = true;
    }

    expect(failed).toBe(true);
    expect(db.messages).toHaveLength(1);
    expect(db.messages[0]!["status"]).toBe("erro");
    expect(db.orders).toHaveLength(0);
  });

  it("10. Garante isolamento total entre restaurantes (cardápio da Empresa A não vaza para Empresa B)", async () => {
    const db = createInMemoryMarmitaDb();
    let promptForB = "";
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      promptForB = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      eh_pedido: true,
                      nome: "Cliente B",
                      qtd_g: 1,
                      itens_identificados: [
                        { nome_produto: "Coca-Cola", categoria: "bebida", quantidade: 1 },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    // Coca-Cola só existe na companyA; na companyB deve ir para revisão (não inventar cardápio de outro restaurante)
    const resB = await processIncomingMessage(db.supabase, db.companyB, {
      phone: "11944443333",
      body: "1 grande e 1 coca",
      externalId: "meta:wamid.iso.b",
    });

    expect(promptForB).not.toContain("Coca-Cola");
    expect(resB.status).toBe("revisar");
    expect(db.orders).toHaveLength(0);
  });

  it("11. Bloqueia qualquer tentativa de envio de mensagem de saída (WhatsApp somente-entrada) e separa mensagens da loja das entradas de clientes", async () => {
    expect(WHATSAPP_INBOUND_ONLY).toBe(true);
    expect(() => assertInboundOnlyWhatsAppPolicy("reply_customer")).toThrow(/WHATSAPP_OUTBOUND_DISABLED/);
    await expect(
      sendWhatsAppOutboundMessage({ companyId: "c1", to: "5511999999999", text: "Olá" }),
    ).rejects.toThrow(/WHATSAPP_OUTBOUND_DISABLED/);

    // Eventos da loja jamais entram como pedidos de cliente.
    const outboundIgnored = extractQrInboundMessage({
      event: "messages.upsert",
      instance: "marmitaria-01",
      data: {
        key: { id: "qr1", remoteJid: "5511999999999@s.whatsapp.net", fromMe: true },
        message: { conversation: "Pedido confirmado" },
      },
    });
    expect(outboundIgnored).toHaveLength(0);

    const inboundAccepted = extractQrInboundMessage({
      event: "messages.upsert",
      instance: "marmitaria-01",
      data: {
        key: { id: "qr2", remoteJid: "5511988887777@s.whatsapp.net", fromMe: false },
        pushName: "João",
        message: { conversation: "Quero 1 M" },
      },
    });
    expect(inboundAccepted).toHaveLength(1);
    expect(inboundAccepted[0]!.phoneNumberId).toBe("qr:marmitaria-01");

    const qrPostRes = await handleQrWebhookPost(
      new Request("https://marmita.test/api/public/whatsapp/qr-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-qr-webhook-secret": QR_SECRET,
        },
        body: JSON.stringify({
          event: "messages.upsert",
          instance: "marmitaria-01",
          data: {
            key: { id: "qr2", remoteJid: "5511988887777@s.whatsapp.net", fromMe: false },
            pushName: "João",
            message: { conversation: "Quero 1 M" },
          },
        }),
      }),
      {
        qrSecret: QR_SECRET,
        supabaseAdmin: createInMemoryMarmitaDb().supabase,
        enqueueMetaMessagesImpl: (async () => ({
          enqueuedIds: ["q1"],
          skippedIds: [],
          failedIds: [],
          errors: [],
        })) as never,
        scheduleDrainWhatsAppQueueImpl: (async () => ({
          claimed: 1,
          processed: 1,
          failed: 0,
          workerId: "w-qr",
        })) as never,
      },
    );
    // O antigo segredo global deixou de ser credencial válida no callback.
    expect(qrPostRes.status).toBe(401);
  });
});
