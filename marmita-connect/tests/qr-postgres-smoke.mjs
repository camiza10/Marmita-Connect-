import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
const db = new PGlite();
await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create schema auth;
create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb);`);
for (const file of readdirSync("drizzle/migrations")
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  try {
    await db.exec(readFileSync("drizzle/migrations/" + file, "utf8"));
  } catch (e) {
    console.log(file, e.message);
    process.exit(1);
  }
}
const c = "11111111-1111-4111-8111-111111111111",
  i = "mc-" + c;
await db.query("insert into companies(id,name) values ($1,$2)", [c, "Teste"]);
await db.query(
  "insert into whatsapp_connections(company_id,phone_number_id,whatsapp_business_account_id,connection_mode,provider_instance_id,status) values ($1,$2,$2,'qr_bridge_inbound',$3,'pendente')",
  [c, "qr:" + i, i],
);
await db.query(
  "update whatsapp_connections set status='ativo',display_phone_number='5511999999999' where company_id=$1",
  [c],
);
assert.equal(
  (await db.query("select whatsapp_connected from companies where id=$1", [c]))
    .rows[0].whatsapp_connected,
  true,
);
await assert.rejects(
  db.query(
    "update whatsapp_connections set phone_number_id='12345' where company_id=$1",
    [c],
  ),
);
await db.query(
  "update whatsapp_connections set status='inativo' where company_id=$1",
  [c],
);
assert.equal(
  (await db.query("select whatsapp_connected from companies where id=$1", [c]))
    .rows[0].whatsapp_connected,
  false,
);
console.log(
  "26 migrations OK; vínculo, ativação, proteção de identidade e desconexão OK",
);
for (const [cmd, phone] of [
  ["OK", "11999990001"],
  ["OKK", "11999990002"],
]) {
  const cust = (
    await db.query(
      "insert into customers(company_id,phone,name) values ($1,$2,'Cliente') returning id",
      [c, phone],
    )
  ).rows[0].id;
  const uid = "wa:qr:" + i + ":msg-" + cmd;
  const msg = (
    await db.query(
      "insert into whatsapp_messages(company_id,phone,body,direction,status,message_uid,phone_number_id,source,received_at) values($1,$2,'Duas médias','inbound','aguardando',$3,$4,'whatsapp_cloud',now()) returning id",
      [c, phone, uid, "qr:" + i],
    )
  ).rows[0].id;
  const ord = (
    await db.query(
      "select complete_whatsapp_message_order($1,$2,$3,0,2,0,(now() at time zone 'America/Sao_Paulo')::date,'{}') id",
      [msg, c, cust],
    )
  ).rows[0].id;
  const event = "echo:qr:" + i + ":reply-" + cmd;
  const args = [c, cust, ord, event, cmd];
  const classify =
    "select financial_classify_by_echo($1,$2,$3,$4,$5,now(),true,'CONFIRMACAO_VALIDADA') result";
  assert.equal(
    (await db.query(classify, args)).rows[0].result.outcome,
    "classified",
  );
  assert.equal(
    (await db.query(classify, args)).rows[0].result.outcome,
    "duplicate",
  );
  const state = (
    await db.query("select financial_state,paid from orders where id=$1", [ord])
  ).rows[0];
  assert.equal(state.financial_state, cmd === "OK" ? "pago" : "fiado");
  assert.equal(state.paid, cmd === "OK");
}
console.log("Pedidos, classificação OK e OKK e repetição idempotente: OK");
await db.close();
