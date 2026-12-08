import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { handleQrWebhookPost } from "../routes/api/public/whatsapp/qr-webhook";
import { manageQr } from "./evolution.server";
import { instanceKey } from "./qr-identity.server";

const infra = vi.hoisted(() => ({
  from: vi.fn(),
  inbound: vi.fn(),
  echo: vi.fn(),
  drain: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: infra.from },
}));
vi.mock("./whatsapp.server", () => ({
  authorizeWhatsAppAdminOperation: async (ctx:{userId?:string}) => ({ companyId: ctx.userId === "admin-b" ? "rest-b" : "rest-a" }),
}));
vi.mock("./whatsapp-webhook.server", () => ({
  enqueueMetaMessages: infra.inbound,
  enqueueMetaBusinessEchoes: infra.echo,
  scheduleDrainWhatsAppQueue: infra.drain,
}));
const master = "individual-callback-test-master-key-123456";
const name = "mc-11111111-1111-4111-8111-111111111111";
type Row = Record<string, string | null>;
let connection: Row | null;
let contextRows: Row[];
let second: Row | null;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("WHATSAPP_QR_WEBHOOK_SECRET", master);
  vi.stubEnv("EVOLUTION_API_URL", "https://evo.example");
  vi.stubEnv("MARMITA_PUBLIC_ORIGIN", "https://app.example");
  vi.stubEnv("EVOLUTION_API_KEY", "test-provision");
  connection = {
    company_id: "rest-a",
    provider_instance_id: name,
    phone_number_id: "qr:" + name,
    connection_mode: "qr_bridge_inbound",
    status: "ativo",
    display_phone_number: "5511990000000",
  };
  contextRows = [];
  second=null;
  for (const fn of [infra.inbound, infra.echo])
    fn.mockResolvedValue({
      enqueuedIds: ["row"],
      failedIds: [],
      skippedIds: [],
      errors: [],
    });
  infra.drain.mockResolvedValue({ claimed: 1, processed: 1, failed: 0 });
  infra.from.mockImplementation((table: string) => {
    let changes: Row | null = null,
      insert = false;
    const filters: Array<(r: Row) => boolean> = [];
    const result = () => {
      if (table === "whatsapp_messages" && changes) {
        if (
          contextRows.some((r) => r["message_uid"] === changes?.["message_uid"])
        )
          return { data: null, error: { code: "23505" } };
        contextRows.push(changes);
        return { data: changes, error: null };
      }
      if (insert && changes) connection = { ...changes, id: "row" };
      const selected = [connection,second].find(r=>r && filters.every(f=>f(r)));
      if (!selected) return {data:null,error:null};
      if (changes) Object.assign(selected, changes);
      return {data:{...selected,id:selected["id"]??"row"},error:null};
    };
    const builder = {
      select: () => builder,
      eq: (k: string, v: string) => {
        filters.push((r) => r[k] === v);
        return builder;
      },
      neq: (k: string, v: string) => {
        filters.push((r) => r[k] !== v);
        return builder;
      },
      update: (r: Row) => {
        changes = r;
        return builder;
      },
      insert: (r: Row) => {
        changes = r;
        insert = true;
        return builder;
      },
      single: async () => result(),
      maybeSingle: async () => result(),
      then: (r: (v: unknown) => unknown) => r(result()),
    };
    return builder;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function post(
  own: boolean,
  body: string,
  options: {
    instance?: string;
    key?: string;
    jid?: string;
    event?: string;
    ctx?: object;
    id?: string;
  } = {},
) {
  const data = {
    event: options.event ?? "messages.upsert",
    instance: options.instance ?? name,
    data: {
      key: {
        remoteJid: options.jid ?? "5511987654321@s.whatsapp.net",
        fromMe: own,
        id: options.id ?? "one",
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: options.ctx
        ? { extendedTextMessage: { text: body, contextInfo: options.ctx } }
        : { conversation: body },
    },
  };
  return handleQrWebhookPost(
    new Request("https://app.example/api/public/whatsapp/qr-webhook", {
      method: "POST",
      headers: {
        "x-qr-webhook-secret":
          options.key ?? instanceKey(name, "callback", master),
      },
      body: JSON.stringify(data),
    }),
    { supabaseAdmin: { from: infra.from } as never },
  );
}
describe("Missão 12.1 — ponte QR", () => {
  it("guarda o cardápio uma vez e encaminha a resposta do mesmo cliente à fila", async () => {
    await post(true, "Hoje temos frango.");
    await post(true, "Hoje temos frango.");
    expect(contextRows).toHaveLength(1);
    expect(contextRows[0]).toMatchObject({
      company_id: "rest-a",
      phone: "11987654321",
      direction: "outbound",
      status: "ignorado",
    });
    expect(infra.inbound).not.toHaveBeenCalled();
    expect((await post(false, "Quero duas médias")).status).toBe(200);
    expect(infra.inbound.mock.calls[0]?.[0][0]).toMatchObject({
      text: "Quero duas médias",
      from: "5511987654321",
      phoneNumberId: "qr:" + name,
    });
  });
  it.each(["OK", "OKK"])(
    "encaminha %s manual à confirmação financeira e separa o mesmo texto do cliente",
    async (cmd) => {
      await post(true, cmd);
      expect(infra.echo.mock.calls[0]?.[0][0]).toMatchObject({
        text: cmd,
        to: "5511987654321",
        standalone: true,
        phoneNumberId: "qr:" + name,
      });
      await post(false, cmd);
      expect(infra.inbound).toHaveBeenCalledOnce();
      expect(infra.echo).toHaveBeenCalledOnce();
    },
  );
  it("trata frases, citações e encaminhamentos como contexto", async () => {
    await post(true, "Tudo OK por aqui");
    await post(true, "OK", { id: "two", ctx: { stanzaId: "quoted" } });
    await post(true, "OKK", { id: "three", ctx: { isForwarded: true } });
    expect(contextRows).toHaveLength(3);
    expect(infra.echo).not.toHaveBeenCalled();
  });
  it("rejeita chave da outra instância e sessão desativada", async () => {
    expect((await post(true, "OK", { instance: "rest-b" })).status).toBe(401);
    expect(infra.from).not.toHaveBeenCalled();
    connection!["status"] = "inativo";
    await post(true, "OK");
    expect(infra.echo).not.toHaveBeenCalled();
  });
  it("descarta grupos, status, identificadores sem telefone e notificações", async () => {
    for (const jid of [
      "123456789@g.us",
      "status@broadcast",
      "5511999999999@lid",
    ])
      await post(true, "OK", { jid });
    await post(true, "OK", { event: "messages.update" });
    expect(infra.echo).not.toHaveBeenCalled();
  });
  it("solicita nova entrega quando a fila falha", async () => {
    infra.inbound.mockResolvedValue({ enqueuedIds: [], failedIds: ["one"] });
    expect((await post(false, "2 M")).status).toBe(503);
  });
  it("segrega leituras, QR, controle e filas simultâneas de A e B", async () => {
    const other = "mc-22222222-2222-4222-8222-222222222222";
    second={...connection,company_id:"rest-b",id:"row-b",provider_instance_id:other,phone_number_id:"qr:"+other,status:"pendente"};
    const calls:string[]=[];
    vi.stubGlobal("fetch",async (input:string,opts:RequestInit)=>{
      const url=new URL(input); calls.push(url.pathname+url.search);
      const instance=url.searchParams.get("instanceName")??url.pathname.split("/").at(-1)!;
      if (url.pathname==="/instance/fetchInstances")return Response.json([{name:instance}]);
      expect((opts.headers as Record<string,string>)["apikey"]).toBe(instanceKey(instance,"session",master));
      if(url.pathname.endsWith("/"+instance) && url.pathname.includes("/connectionState/"))
        return Response.json({instance:{instanceName:instance,state:"close"}});
      if(url.pathname.includes("/connect/"))return Response.json({base64:"data:image/png;base64,"+Buffer.from(instance).toString("base64")});
      if(url.pathname.includes("/delete/"))return Response.json({status:"SUCCESS"});
      throw new Error("Rota inesperada");
    });
    const adminA={userId:"admin-a"} as Parameters<typeof manageQr>[0];
    const adminB={userId:"admin-b"} as Parameters<typeof manageQr>[0];
    const [a,b]=await Promise.all([manageQr(adminA,"refresh"),manageQr(adminB,"refresh")]);
    expect(a.qr).toContain(Buffer.from(name).toString("base64"));
    expect(b.qr).toContain(Buffer.from(other).toString("base64"));
    connection!["status"]="ativo";second["status"]="ativo";
    await Promise.all([post(false,"1 P",{jid:"5511999991111@s.whatsapp.net"}),post(false,"2 M",{instance:other,key:instanceKey(other,"callback",master),jid:"5511999992222@s.whatsapp.net"})]);
    expect(infra.inbound.mock.calls.map(c=>[c[0][0].phoneNumberId,c[0][0].from])).toEqual(expect.arrayContaining([
      ["qr:"+name,"5511999991111"],["qr:"+other,"5511999992222"]]));
    calls.length=0;
    await manageQr(adminA,"disconnect");
    expect(calls.every(c=>!c.includes(other))).toBe(true);
    expect(second["status"]).toBe("ativo");
    expect((await post(true,"OK",{instance:other})).status).toBe(401);
  });

  it("não devolve QR, segredo ou conexão confirmada ao falhar o provedor", async()=>{
    vi.stubGlobal("fetch",async()=>new Response(master,{status:503}));
    await expect(manageQr({} as never,"status")).rejects.toThrow(/^Evolution API indisponível ou acesso recusado \(503\)\.$/);
  });

  it("cria, atualiza QR, verifica número, desconecta e reconecta com nova credencial", async () => {
    connection = null;
    const names: string[] = [];
    let open = false;
    const http = vi.fn(async (input: string, opts: RequestInit) => {
      const url = new URL(input),
        headers = opts.headers as Record<string, string>;
      expect(url.origin).toBe("https://evo.example");
      if (url.pathname === "/instance/create") {
        const body = JSON.parse(String(opts.body));
        names.push(body.instanceName);
        expect(headers["apikey"]).toBe("test-provision");
        expect(body.webhook.headers["x-qr-webhook-secret"]).toBe(
          instanceKey(body.instanceName, "callback", master),
        );
        expect(body.token).toBe(
          instanceKey(body.instanceName, "session", master),
        );
        expect(body.webhook.events).toEqual([
          "MESSAGES_UPSERT",
          "CONNECTION_UPDATE",
        ]);
        return Response.json({});
      }
      const n = names.at(-1)!;
      if (
        url.pathname === "/instance/fetchInstances" &&
        headers["apikey"] === "test-provision"
      ) {
        const expected = url.searchParams.get("instanceName");
        return Response.json(
          names.includes(expected ?? "") ? [{ name: expected }] : [],
        );
      }
      expect(headers["apikey"]).toBe(instanceKey(n, "session", master));
      if (url.pathname === "/instance/connectionState/" + n)
        return Response.json({
          instance: { instanceName: n, state: open ? "open" : "close" },
        });
      if (url.pathname === "/instance/fetchInstances")
        return Response.json([
          {
            name: n,
            connectionStatus: open ? "open" : "close",
            ownerJid: "5511999999999@s.whatsapp.net",
          },
        ]);
      if (url.pathname === "/instance/connect/" + n)
        return Response.json({ base64: "data:image/png;base64,dGVzdA==" });
      if (
        url.pathname === "/instance/delete/" + n &&
        opts.method === "DELETE"
      ) {
        open = false;
        return Response.json({ status: "SUCCESS" });
      }
      throw new Error("Operação inesperada");
    });
    vi.stubGlobal("fetch", http);
    expect((await manageQr({} as never, "connect")).state).toBe("pairing");
    expect((await manageQr({} as never, "refresh")).qr).toBeTruthy();
    open = true;
    expect(await manageQr({} as never, "status")).toMatchObject({
      state: "connected",
      phone: "5511999999999",
      qr: null,
    });
    open = false;
    expect((await manageQr({} as never, "status")).state).toBe("pending");
    expect((await manageQr({} as never, "disconnect")).state).toBe("offline");
    await manageQr({} as never, "connect");
    expect(new Set(names).size).toBe(2);
  });
});
