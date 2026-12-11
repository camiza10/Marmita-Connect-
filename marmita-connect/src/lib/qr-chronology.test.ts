import { it, expect } from "vitest";
import { processVerifiedBusinessEcho } from "./whatsapp-webhook.server";

const date = "2026-12-07", now = new Date(date + "T15:00:00Z"), phone = "11987654321";
const earlier = new Date(+now - 60000).toISOString();
const origin = { order_id:"pedido", received_at:earlier };
it.each([
  ["origem anterior", [origin], true],
  ["nenhuma origem anterior da sessão", [], false],
  ["origem de outro pedido", [{...origin,order_id:"outro"}], false],
  ["eco no mesmo segundo", [{...origin,received_at:now.toISOString()}], false],
  ["dois eventos empatados", [origin, origin], false],
] as const)("eco QR com %s", async (_scenario, rows, allowed) => {
  const filters: Record<string,string> = {};
  let commits = 0;
  const builder = {
    select:()=>builder, eq:(k:string,v:string)=>{filters[k]=v;return builder;},
    lte:(k:string,v:string)=>{filters[k]=v;return builder;}, order:()=>builder,
    limit:async()=>({data:rows,error:null}),
  };
  const db = {
    from:(table:string)=>{expect(table).toBe("whatsapp_messages");return builder;},
    rpc:async (name:string) => {
      switch(name){
        case "find_customer_by_phone": return {data:[{id:"c",phone}],error:null};
        case "has_inflight_customer_order_message": return {data:false,error:null};
        case "financial_echo_context": return {data:{
          source:"verified_business_echo",body:"OK",eventId:"echo:e",actorAuthorized:true,provenanceVerified:true,
          standalone:true,quoted:false,forwarded:false,companyId:"a",customerId:"c",phone,conversationId:"wa:a:c",
          today:date,commandDate:date,explicitOrderId:null,processedEventIds:[],
          orders:[{id:"pedido",companyId:"a",customerId:"c",phone,conversationId:"wa:a:c",date,total:38,
            state:"PENDENTE",cancelled:false,paymentState:"NONE",confirmed:false}],
        },error:null};
        case "financial_classify_by_echo": commits++; return {data:{outcome:"classified",state:"pago",order_id:"pedido",reason:"CONFIRMACAO_VALIDADA"},error:null};
        default: throw new Error(name);
      }
    },
  };
  const result=await processVerifiedBusinessEcho(db as never,"a",{messageId:"e",text:"OK",from:"5511900000000",
    to:phone,phoneNumberId:"qr:s",wabaId:null,standalone:true,quoted:false,forwarded:false,timestamp:String(+now/1000)},now);
  expect(filters).toEqual({company_id:"a",phone_number_id:"qr:s",phone,direction:"inbound",received_at:now.toISOString()});
  expect(result.result?.reason).toBe(allowed?"CONFIRMACAO_VALIDADA":"CONTEXTO_QR_AMBIGUO");
  expect(commits).toBe(allowed?1:0);
});
