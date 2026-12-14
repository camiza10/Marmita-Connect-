import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { completeMetaSignup, metaSignupConfig } from "./meta-signup.server";
import { readSignupEvent, openMetaSignup } from "./meta-signup";
import {
  extractBusinessEchoes,
  extractMessages,
} from "@/routes/api/public/whatsapp/meta-webhook";
import { enqueueMetaBusinessEchoes } from "./whatsapp-webhook.server";

const root = "https://preview.test";
const phone = "1234567",
  waba = "9876543",
  app = "7654321",
  business = "5511999998888";
const callback = root + "/api/public/whatsapp/meta-webhook";
const tables = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: tables,
}));

function context(company = "tenant-a", admin = true) {
  return {
    userId: "operator",
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { company_id: company } }),
          }),
        }),
      }),
      rpc: async () => ({ data: admin }),
    },
  } as never;
}
const data = {
  companyId: "tenant-a",
  code: "single-use-test-grant",
  wabaId: waba,
  phoneNumberId: phone,
};
const row = {
  company_id: "tenant-a",
  phone_number_id: phone,
  whatsapp_business_account_id: waba,
  display_phone_number: business,
  status: "ativo",
};
let writes: Record<string, unknown>[];
let owner: string | undefined;
let eventFields: string[];
let eligible: boolean;
let override: string | undefined;
let methods: string[];
function graph(url: RequestInfo | URL, options?: RequestInit) {
  const p = new URL(String(url)).pathname;
  methods.push((options?.method ?? "GET") + " " + p);
  const token = (options?.headers as { Authorization?: string })?.Authorization;
  if (p.endsWith("/subscriptions"))
    return Response.json({
      data: [
        {
          object: "whatsapp_business_account",
          active: true,
          callback_url: callback,
          fields: eventFields.map((name) => ({ name })),
        },
      ],
    });
  if (p.endsWith("/oauth/access_token"))
    return Response.json({ access_token: "scoped-test-token" });
  if (p.endsWith("/phone_numbers")) {
    expect(token).toBe("Bearer scoped-test-token");
    return Response.json({
      data: [
        { id: phone, display_phone_number: business, is_on_biz_app: eligible },
      ],
    });
  }
  if (p.endsWith("/" + phone)) return Response.json({ id: phone });
  if (p.endsWith("/subscribed_apps"))
    return options?.method === "POST"
      ? Response.json({ success: true })
      : Response.json({
          data: override
            ? [
                {
                  whatsapp_business_api_data: { id: app },
                  override_callback_uri: override,
                },
              ]
            : [],
        });
  throw new Error("Rota Graph inesperada");
}
beforeEach(() => {
  vi.stubEnv("WHATSAPP_APP_ID", app);
  vi.stubEnv("WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID", "654321");
  for (const k of [
    "WHATSAPP_APP_SECRET",
    "WHATSAPP_VERIFY_TOKEN",
    "WHATSAPP_ACCESS_TOKEN",
  ])
    vi.stubEnv(k, "test-" + k);
  vi.stubEnv("MARMITA_PUBLIC_ORIGIN", root);
  vi.stubEnv("VERCEL_ENV", "development");
  writes = [];
  methods = [];
  owner = undefined;
  override = undefined;
  eligible = true;
  eventFields = ["messages", "smb_message_echoes"];
  tables.from.mockReset().mockImplementation((table: string) => {
    if (table === "companies")
      return { update: () => ({ eq: async () => ({ error: null }) }) };
    return {
      select: () => ({
        eq: (key: string) => ({
          maybeSingle: async () => ({
            data:
              key === "phone_number_id" && owner ? { company_id: owner } : null,
          }),
        }),
      }),
      insert: (value: Record<string, unknown>) => {
        writes.push(value);
        return {
          select: () => ({
            single: async () => ({
              data: { id: "row", status: value["status"] },
              error: null,
            }),
          }),
        };
      },
    };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const complete = (ctx = context(), origin = root) =>
  completeMetaSignup(ctx, data, origin, async (u, o) => graph(u, o));
describe("Cadastro oficial da Meta", () => {
  it("expõe somente parâmetros públicos e verifica callback, concessão, telefone, inscrição e empresa", async () => {
    expect(Object.keys(metaSignupConfig()!).sort()).toEqual([
      "appId",
      "configId",
      "origin",
      "version",
    ]);
    expect(await complete()).toMatchObject({ status: "ativo" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      company_id: "tenant-a",
      connection_mode: "cloud_coexistence",
      coexistence_enabled: true,
    });
    expect(JSON.stringify(writes)).not.toContain("scoped-test-token");
    expect(methods.filter((p) => p.startsWith("POST"))).toEqual([
      "POST /v25.0/oauth/access_token",
      "POST /v25.0/" + waba + "/subscribed_apps",
    ]);
  });
  it("recusa usuário sem privilégio, mudança de empresa e origem diferente antes de acessar a Meta", async () => {
    await expect(complete(context("tenant-a", false))).rejects.toThrow();
    await expect(complete(context("tenant-b"))).rejects.toThrow();
    await expect(complete(context(), "https://outra.test")).rejects.toThrow();
    expect(methods).toEqual([]);
  });
  it("conserva vínculo de outra empresa e callback de outro ambiente", async () => {
    owner = "tenant-b";
    await expect(complete()).rejects.toThrow("outra conta");
    owner = undefined;
    override = "https://producao.test/hook";
    await expect(complete()).rejects.toThrow("outro ambiente");
    expect(writes).toEqual([]);
    expect(
      methods.filter(
        (p) => p.startsWith("POST") && p.endsWith("/subscribed_apps"),
      ),
    ).toEqual([]);
  });
  it("exige os dois eventos assinados e a elegibilidade do telefone", async () => {
    eventFields = ["messages"];
    await expect(complete()).rejects.toThrow("smb_message_echoes");
    eventFields.push("smb_message_echoes");
    eligible = false;
    await expect(complete()).rejects.toThrow("elegível");
    expect(writes).toEqual([]);
  });
  it("aceita o evento de Coexistência apenas do domínio oficial", () => {
    const payload = {
      type: "WA_EMBEDDED_SIGNUP",
      event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING",
      data: { waba_id: waba, phone_number_id: phone },
    };
    expect(readSignupEvent("https://facebook.com.example", payload)).toBeNull();
    expect(
      readSignupEvent("https://www.facebook.com", JSON.stringify(payload)),
    ).toEqual({ wabaId: waba, phoneNumberId: phone });
    expect(
      readSignupEvent("https://web.facebook.com", {
        ...payload,
        event: "CANCEL",
      }),
    ).toBe("cancelled");
  });
  it.each([true, false])(
    "combina o código de uso único com o evento na ordem recebida (%s)",
    async (codeFirst) => {
      const target = Object.assign(new EventTarget(), {
        setTimeout,
        clearTimeout,
      });
      vi.stubGlobal("window", target);
      const msg = () =>
        target.dispatchEvent(
          new MessageEvent("message", {
            origin: "https://www.facebook.com",
            data: {
              type: "WA_EMBEDDED_SIGNUP",
              event: "FINISH",
              data: { waba_id: waba, phone_number_id: phone },
            },
          }),
        );
      const pending = openMetaSignup(
        {
          init: () => {},
          login: (cb) => {
            if (!codeFirst) msg();
            cb({ authResponse: { code: "grant" } });
            if (codeFirst) msg();
          },
        },
        "654321",
        new AbortController().signal,
      );
      expect(await pending).toEqual({
        code: "grant",
        wabaId: waba,
        phoneNumberId: phone,
      });
    },
  );
});
describe("Eventos oficiais somente de entrada", () => {
  const echo = {
    messageId: "wamid.1",
    text: "OK",
    from: business,
    to: "5511998761234",
    timestamp: String(Math.floor(Date.now() / 1000)),
    phoneNumberId: phone,
    wabaId: waba,
    quoted: false,
    forwarded: false,
    standalone: true,
  };
  it("descarta eco de remetente ou WABA diferente, guarda cardápio como contexto e enfileira OKK", async () => {
    const inserts: Record<string, unknown>[] = [];
    const db = {
      from: (name: string) =>
        name === "whatsapp_connections"
          ? {
              select: () => ({
                eq: () => ({
                  eq: () => ({ maybeSingle: async () => ({ data: row }) }),
                }),
              }),
            }
          : {
              insert: (r: Record<string, unknown>) => {
                inserts.push(r);
                return {
                  error: null,
                  select: () => ({
                    single: async () => ({ data: { id: "new" } }),
                  }),
                };
              },
            },
    };
    for (const change of [
      { from: echo.to },
      { wabaId: "00000" },
      { text: "Bom dia, hoje tem frango" },
      { text: "OKK" },
    ])
      await enqueueMetaBusinessEchoes([{ ...echo, ...change }], db as never);
    expect(
      inserts.map((r) => [r["status"], r["direction"], r["company_id"]]),
    ).toEqual([
      ["ignorado", "outbound", "tenant-a"],
      ["aguardando", "outbound", "tenant-a"],
    ]);
  });
  it("não interpreta mensagens do próprio número como pedido ou campos alheios como eco", () => {
    const m = {
      id: "wamid.1",
      type: "text",
      from: business,
      to: echo.to,
      timestamp: echo.timestamp,
      text: { body: "OK" },
    };
    const value = {
      metadata: { phone_number_id: phone, display_phone_number: business },
      messages: [m],
      message_echoes: [m],
    };
    const p = {
      object: "whatsapp_business_account",
      entry: [{ id: waba, changes: [{ field: "messages", value }] }],
    };
    expect(extractMessages(p)).toEqual([]);
    expect(extractBusinessEchoes(p)).toEqual([]);
  });
});
