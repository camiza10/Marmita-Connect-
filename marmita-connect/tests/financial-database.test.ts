import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { classifyWithPersistence, type FinancialCommit } from "../src/lib/financial-persistence";
import type { FinancialContext } from "../src/lib/financial-command";

// Cluster local exclusivo, inicializado pelo runner e autenticado por senha aleatória.
const enabled = process.env["FINANCIAL_LOCAL_DB_TESTS"] === "1";
const sql = postgres({ host:"127.0.0.1",port:55439,database:"postgres",username:"postgres",
  password:process.env["MARMITA_TEST_PG_PASSWORD"], max:12,onnotice:()=>{} });
const companyA = randomUUID(), companyB = randomUUID(), userA = randomUUID(), userB = randomUUID(), unauthorized = randomUUID();
let customer: string;
let legacySnapshot: unknown;
const now = () => new Date().toISOString();
async function asUser<T>(id: string, run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE authenticated`;
    await tx`SELECT set_config('request.jwt.claim.sub', ${id}, true)`;
    await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({sub:id,role:"authenticated"})}, true)`;
    await tx`SET LOCAL statement_timeout = '5s'`;
    return run(tx);
  });
  return result as T;
}
async function newCustomer(company = companyA) {
  const id = randomUUID();
  await sql`INSERT INTO customers(id,company_id,name,phone) VALUES(${id},${company},'Synthetic financial test',${'11'+Math.floor(100000000+Math.random()*899999999)})`;
  return id;
}
async function pending(cust = customer, event = randomUUID()) {
  return asUser(userA, async (tx) => {
    const [row] = await tx`SELECT create_manual_or_reviewed_order(${cust},3,0,6,(now() at time zone 'America/Sao_Paulo')::date,'aguardando_classificacao','manual',${event}) AS data`;
    return row.data as { id: string; total: number; financial_state: string; paid: boolean; settled_by_payment: boolean };
  });
}
async function classify(orderId: string, command: "OK" | "OKK" = "OK", eventId = randomUUID(), actor = userA, receivedAt = now()) {
  return classifyWithPersistence({
    load: async () => asUser(actor, async (tx) => {
      const [row] = await tx`SELECT financial_command_context(${orderId},${eventId},${command},${receivedAt}) AS data`;
      return row.data as FinancialContext;
    }),
    commit: async (_request, decision) => asUser(actor, async (tx) => {
      const [row] = await tx`SELECT financial_classify_order(${orderId},${eventId},${command},${receivedAt},${decision.acao_financeira === 'SOLICITAR_CLASSIFICACAO'},${decision.motivo}) AS data`;
      return row.data as FinancialCommit;
    }),
  }, { orderId, command, eventId });
}
async function payment(cust: string, amount: number, idempotencyKey: string = randomUUID()) {
  return asUser(userA, async (tx) => tx`SELECT financial_register_payment(${cust},${amount},'test',NULL,${idempotencyKey})`);
}
async function legacy(cust: string, total: number, paid = false, settled = false) {
  const id = randomUUID();
  await sql`INSERT INTO orders(id,company_id,customer_id,quantity,unit_price,paid,settled_by_payment,order_date)
    VALUES(${id},${companyA},${cust},1,${total},${paid},${settled},(clock_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date-1)`;
  return id;
}
async function row(id: string) { const [r] = await sql`SELECT * FROM orders WHERE id=${id}`; return r; }

(enabled ? describe : describe.skip)("isolated PostgreSQL financial infrastructure (real SQL, synthetic auth)", () => {
  beforeAll(async () => {
    const [proof] = await sql`SELECT current_setting('data_directory') AS directory, inet_server_addr() AS address`;
    expect(dirname(dirname(proof.directory))).toBe(tmpdir());
    expect(basename(dirname(proof.directory))).toMatch(/^marmita-postgres-[a-zA-Z0-9]+$/);
    expect(basename(proof.directory)).toBe("data");
    expect(proof.directory).toBe(process.env["MARMITA_TEST_PG_DIR"]);
    expect(proof.address).toBe("127.0.0.1");
    const [fresh] = await sql`SELECT to_regclass('public.companies') AS existing`;
    expect(fresh.existing).toBeNull();
    await sql.unsafe(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,raw_user_meta_data jsonb);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;`);
    const dir = new URL('../drizzle/migrations/',import.meta.url);
    const migrations = (await readdir(dir)).filter(f=>f.endsWith('.sql')).sort();
    expect(migrations).toHaveLength(27);
    async function migrate(files:string[]) {
      const session=await sql.reserve();
      try { for(const file of files) await session.unsafe(await readFile(new URL(file,dir),'utf8')); }
      finally { session.release(); }
    }
    await migrate(migrations.slice(0,10));
    await sql`INSERT INTO companies(id,name,price_g,price_p) VALUES(${companyA},'Synthetic A',20,18),(${companyB},'Synthetic B',20,18)`;
    await sql`INSERT INTO auth.users(id) VALUES(${userA}),(${userB}),(${unauthorized})`;
    await sql`INSERT INTO profiles(id,company_id) VALUES(${userA},${companyA}),(${userB},${companyB}),(${unauthorized},${companyA})`;
    const c = await newCustomer();
    await legacy(c, 100); await legacy(c,60,true); await legacy(c,40,true,true);
    await sql`INSERT INTO payments(company_id,customer_id,amount) VALUES(${companyA},${c},40)`;
    const [before] = await sql`SELECT jsonb_agg(to_jsonb(o) ORDER BY id) AS data FROM orders o`;
    legacySnapshot = before.data;
    await migrate(migrations.slice(10));
    const [after] = await sql`SELECT jsonb_agg((SELECT jsonb_object_agg(e.key,e.value) FROM jsonb_each(to_jsonb(o)) e WHERE e.key IN (SELECT jsonb_object_keys(${sql.json(before.data[0])}::jsonb))) ORDER BY id) AS data FROM orders o`;
    expect(after.data).toEqual(legacySnapshot);
    await sql`INSERT INTO financial_permissions(company_id,user_id,can_classify) VALUES(${companyA},${userA},true),(${companyB},${userB},true)`;
  });
  afterAll(async () => { await sql.end(); });
  it("proposal leaves all synthetic historical fields and balances intact", async () => {
    const [check] = await sql`SELECT count(*)::int AS n FROM orders WHERE financial_state IS NOT NULL`;
    expect(check.n).toBe(0);
    const [balance] = await sql`SELECT sum(CASE WHEN NOT paid OR settled_by_payment THEN total ELSE 0 END)-(SELECT sum(amount) FROM payments) AS n FROM orders`;
    expect(Number(balance.n)).toBe(100);
  });
  it("creates pending 6G+3P for exactly R$174 without a payment", async () => {
    customer = await newCustomer(); const p = await pending();
    expect(p).toMatchObject({total:174,financial_state:'aguardando_classificacao',paid:false,settled_by_payment:false});
    const [count] = await sql`SELECT count(*)::int AS n FROM payments WHERE customer_id=${customer}`;
    expect(count.n).toBe(0);
  });
  it("pending creation is idempotent", async () => {
    const c = await newCustomer(), e = randomUUID();
    const [a,b] = await Promise.all([pending(c,e),pending(c,e)]); expect(a.id).toBe(b.id);
    const [count] = await sql`SELECT count(*)::int AS n FROM orders WHERE customer_id=${c}`; expect(count.n).toBe(1);
  });
  it.each(['OK','OKK'] as const)("%s traverses real evaluator and SQL transaction preserving one BRL174 sale", async command => {
    const c = await newCustomer(), p = await pending(c);
    const result = await classify(p.id,command);
    expect(result.validation.acao_financeira).toBe('SOLICITAR_CLASSIFICACAO');
    expect(result.result).toMatchObject({outcome:'classified',state:command==='OK'?'pago':'fiado',total:174});
    const [counts] = await sql`SELECT (SELECT count(*)::int FROM orders WHERE customer_id=${c}) AS orders,(SELECT count(*)::int FROM payments WHERE customer_id=${c}) AS payments`;
    expect(counts).toMatchObject({orders:1,payments:0});
  });
  it("same event returns persistent duplicate without a second audit or transition", async () => {
    const p = await pending(await newCustomer()), e = randomUUID();
    const first = await classify(p.id,'OK',e), second = await classify(p.id,'OK',e);
    expect(second.result.outcome).toBe('duplicate'); expect(second.result.audit_id).toBe(first.result.audit_id);
    const [count] = await sql`SELECT count(*)::int AS n FROM financial_events WHERE event_id=${e}`; expect(count.n).toBe(1);
  });
  it("same event with conflicting command never overwrites original", async () => {
    const p = await pending(await newCustomer()), e = randomUUID(); await classify(p.id,'OK',e);
    expect((await classify(p.id,'OKK',e)).result.outcome).toBe('conflict'); expect((await row(p.id)).financial_state).toBe('pago');
  });
  it("distinct event cannot classify an already classified order", async () => {
    const p = await pending(await newCustomer()); await classify(p.id,'OK');
    expect((await classify(p.id,'OKK')).result.reason).toBe('PEDIDO_JA_CLASSIFICADO');
  });
  it("concurrent OK/OKK has exactly one committed classification", async () => {
    const p = await pending(await newCustomer());
    const results = await Promise.all([classify(p.id,'OK'),classify(p.id,'OKK')]);
    expect(results.filter(r=>r.result.outcome==='classified')).toHaveLength(1);
    const [count] = await sql`SELECT count(*)::int AS n FROM financial_events WHERE order_id=${p.id} AND outcome='classified'`; expect(count.n).toBe(1);
  });
  it("concurrent same event has one classification and one duplicate", async () => {
    const p = await pending(await newCustomer()), e = randomUUID(); const results = await Promise.all([classify(p.id,'OK',e),classify(p.id,'OK',e)]);
    expect(results.map(r=>r.result.outcome).sort()).toEqual(['classified','duplicate']);
  });
  it("FIFO skips pending R$174 and settles only old R$100 debt", async () => {
    const c = await newCustomer(), p = await pending(c), old = await legacy(c,100); await payment(c,100);
    expect((await row(p.id)).paid).toBe(false); expect((await row(old)).settled_by_payment).toBe(true);
  });
  it("partial R$40 payment blocks pending classification and does not settle it", async () => {
    const c=await newCustomer(),p=await pending(c); await legacy(c,100); await payment(c,40);
    expect((await classify(p.id)).result.reason).toBe('PAGAMENTO_PARCIAL_OU_NAO_RASTREAVEL'); expect((await row(p.id)).paid).toBe(false);
  });
  it.each(["OK", "OKK"] as const)("revalida o saldo no commit %s após leitura anterior ao pagamento", async command => {
    const c = await newCustomer(), p = await pending(c), old = await legacy(c, 100);
    const event = randomUUID();
    const [before] = await sql`SELECT financial_echo_context(${companyA},${c},${event},${command},now()) AS data`;
    expect(before.data.orders[0].paymentState).toBe("NONE");
    await payment(c, 40);
    const [operator] = await asUser(userA, tx => tx`SELECT financial_classify_order(${p.id},${randomUUID()},${command},now(),true,'CONFIRMACAO_VALIDADA') AS data`);
    expect(operator.data.reason).toBe("PAGAMENTO_PARCIAL_OU_NAO_RASTREAVEL");
    const echo = async () => (await sql`SELECT financial_classify_by_echo(${companyA},${c},${p.id},${event},${command},now(),true,'CONFIRMACAO_VALIDADA') AS data`)[0].data;
    expect(await echo()).toMatchObject({outcome:"blocked",reason:"PAGAMENTO_PARCIAL_OU_NAO_RASTREAVEL"});
    expect((await echo()).outcome).toBe("duplicate");
    expect(await row(p.id)).toMatchObject({paid:false,financial_state:"aguardando_classificacao",total:"174.00"});
    expect((await row(old)).paid).toBe(false);
    const [balance] = await sql`SELECT 100-sum(amount) AS remaining,count(*)::int AS entries FROM payments WHERE company_id=${companyA} AND customer_id=${c}`;
    expect(Number(balance.remaining)).toBe(60);
    expect(balance.entries).toBe(1);
    await payment(c, 60);
    expect((await row(old)).settled_by_payment).toBe(true);
    expect((await classify(p.id, command)).result.state).toBe(command === "OK" ? "pago" : "fiado");
  });
  it("new fiado participates in FIFO and settles without repricing", async () => {
    const c=await newCustomer(),p=await pending(c); await classify(p.id,'OKK'); await payment(c,174);
    expect(await row(p.id)).toMatchObject({financial_state:'fiado',paid:true,settled_by_payment:true,total:'174.00'});
  });
  it("OK e dois OKK do mesmo contato acumulam só o fiado, preservam o histórico e permitem duas baixas sem duplicar", async () => {
    const id = await newCustomer();
    async function confirm(command: "OK" | "OKK") {
      const order = await pending(id);
      const event = randomUUID();
      const echo = () => sql`SELECT financial_classify_by_echo(${companyA},${id},${order.id},${event},${command},now(),true,'CONFIRMACAO_VALIDADA') AS result`;
      expect((await echo())[0].result.outcome).toBe("classified");
      expect((await echo())[0].result.outcome).toBe("duplicate");
    }
    async function openBalance() {
      const rows = await asUser(userA, tx => tx`SELECT balance FROM get_customer_balances(${companyA}) WHERE customer_id=${id}`);
      return Number(rows[0]?.balance ?? 0);
    }
    await confirm("OK");
    expect(await openBalance()).toBe(0);
    await confirm("OKK");
    await confirm("OKK");
    expect(await openBalance()).toBe(348);
    const key = randomUUID();
    await payment(id, 48, key);
    await payment(id, 48, key);
    expect(await openBalance()).toBe(300);
    await payment(id, 300);
    expect(await openBalance()).toBe(0);
    const purchases = await asUser(userA, tx => tx`SELECT order_date, qty_p, qty_m, qty_g, total, paid FROM orders WHERE customer_id=${id} AND financial_state='fiado'`);
    expect(purchases).toHaveLength(2);
    for (const o of purchases) {
      expect(o.order_date).toBeTruthy();
      expect([o.qty_p, o.qty_m, o.qty_g, Number(o.total), o.paid]).toEqual([3, 0, 6, 174, true]);
    }
    const receipts = await asUser(userA, tx => tx`SELECT amount FROM payments WHERE customer_id=${id} ORDER BY amount`);
    expect(receipts.map(p => Number(p.amount))).toEqual([48, 300]);
    expect(await asUser(userB, tx => tx`SELECT id FROM payments WHERE customer_id=${id}`)).toHaveLength(0);
  });

  it("concurrent payments preserve sum and leave pending untouched", async () => {
    const c=await newCustomer(),p=await pending(c),old=await legacy(c,100); await Promise.all([payment(c,40),payment(c,60)]);
    const [sum] = await sql`SELECT sum(amount) AS n FROM payments WHERE customer_id=${c}`;
    expect(Number(sum.n)).toBe(100); expect((await row(old)).paid).toBe(true); expect((await row(p.id)).paid).toBe(false);
  });
  it("idempotent register_payment with same _idempotency_key creates only 1 payment and reconciles safely", async () => {
    const c = await newCustomer(), p = await pending(c), key = randomUUID();
    await classify(p.id, 'OKK');
    const [a, b] = await Promise.all([payment(c, 174, key), payment(c, 174, key)]);
    expect(a[0].financial_register_payment).toBe(b[0].financial_register_payment);
    const [count] = await sql`SELECT count(*)::int AS n FROM payments WHERE customer_id=${c}`;
    expect(count.n).toBe(1);
  });
  it("QR: duas empresas, mesmo telefone, reinício do cliente SQL, OK/OKK e idempotência", async () => {
    const phone="11987654321";
    async function prepare(cid:string) {
      const name="mc-"+randomUUID(), pid="qr:"+name;
      await sql`INSERT INTO whatsapp_connections(company_id,phone_number_id,whatsapp_business_account_id,provider_instance_id,connection_mode,status) VALUES(${cid},${pid},${pid},${name},'qr_bridge_inbound','ativo')`;
      const [cust]=await sql`INSERT INTO customers(company_id,name,phone) VALUES(${cid},'Teste QR',${phone}) RETURNING id`;
      const [msg]=await sql`INSERT INTO whatsapp_messages(company_id,phone,body,direction,status,message_uid,phone_number_id,source,received_at)
        VALUES(${cid},${phone},'Duas médias','inbound','aguardando',${"wa:"+pid+":pedido"},${pid},'whatsapp_cloud',now()) RETURNING id`;
      const [order]=await sql`SELECT complete_whatsapp_message_order(${msg.id},${cid},${cust.id},0,2,0,(now() at time zone 'America/Sao_Paulo')::date,'{}') id`;
      return {cid,pid,customer:cust.id,order:order.id};
    }
    const [a,b]=await Promise.all([prepare(companyA),prepare(companyB)]);
    const fresh=postgres({host:"127.0.0.1",port:55439,database:"postgres",username:"postgres",password:process.env["MARMITA_TEST_PG_PASSWORD"],max:2});
    try {
      for(const [data,cmd] of [[a,"OK"],[b,"OKK"]] as const) {
        const event="echo:"+data.pid+":confirmacao";
        const context=(await fresh`SELECT financial_echo_context(${data.cid},${data.customer},${event},${cmd},now()) payload`)[0].payload;
        const committed=await classifyWithPersistence({load:async()=>context,commit:async(_,v)=>(await fresh`SELECT financial_classify_by_echo(${data.cid},${data.customer},${v.pedido_id},${event},${cmd},now(),${v.acao_financeira==="SOLICITAR_CLASSIFICACAO"},${v.motivo}) payload`)[0].payload},{orderId:data.order,eventId:event,command:cmd});
        expect(committed.result.state).toBe(cmd==="OK"?"pago":"fiado");
        expect((await fresh`SELECT financial_classify_by_echo(${data.cid},${data.customer},${data.order},${event},${cmd},now(),true,'CONFIRMACAO_VALIDADA') payload`)[0].payload.outcome).toBe("duplicate");
      }
    } finally {await fresh.end();}
    for(const [uid,own,other] of [[userA,a,b],[userB,b,a]] as const) {
      await asUser(uid,async tx=>{
        for(const table of ["whatsapp_connections","customers","orders","whatsapp_messages","financial_events"]){
          const visible=await tx`SELECT company_id FROM ${tx(table)} WHERE company_id IN (${own.cid},${other.cid})`;
          expect(visible.length).toBeGreaterThan(0);
          expect(visible.every(r=>r.company_id===own.cid)).toBe(true);
        }
      });
      await expect(asUser(uid,tx=>tx`UPDATE whatsapp_connections SET status='inativo' WHERE company_id=${other.cid}`)).rejects.toThrow(/permission denied/i);
    }
  });
  it("confirma em paralelo dois clientes da mesma marmitaria na conversa correspondente", async () => {
    const [first, second] = await Promise.all([newCustomer(), newCustomer()]);
    const [paid, due] = await Promise.all([pending(first), pending(second)]);
    const results = await Promise.all([[first,paid.id,"OK"], [second,due.id,"OKK"]].map(async ([client, order, command]) => {
      const event=randomUUID();
      const [ctx]=await sql`SELECT financial_echo_context(${companyA},${client},${event},${command},now()) AS data`;
      expect(ctx.data.orders.map((candidate:{id:string})=>candidate.id)).toEqual([order]);
      const [res]=await sql`SELECT financial_classify_by_echo(${companyA},${client},${order},${event},${command},now(),true,'CONFIRMACAO_VALIDADA') AS data`;
      return res.data;
    }));
    expect(results[0]).toMatchObject({order_id:paid.id,state:"pago"});
    expect(results[1]).toMatchObject({order_id:due.id,state:"fiado"});
  });
  it("zz_financial_require_audit_event blocks privileged direct classification without financial_events row", async () => {
    const c = await newCustomer(), p = await pending(c);
    await expect(sql`UPDATE orders SET financial_state='pago', paid=true WHERE id=${p.id}`).rejects.toThrow('Violação de integridade financeira');
  });
});
