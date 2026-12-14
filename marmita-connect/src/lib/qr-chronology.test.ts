import { it, expect, vi } from "vitest";
import { processVerifiedBusinessEcho } from "./whatsapp-webhook.server";

it.each(["OK", "OKK"])("eco da integração desativada nunca classifica %s", async text => {
  const db = {from:vi.fn(), rpc:vi.fn()};
  const result = await processVerifiedBusinessEcho(db as never, "empresa", {
    messageId:"antigo", from:"5511990001111", to:"5511990002222", text, phoneNumberId:"qr:antiga",
    wabaId:null, timestamp:null, standalone:true, forwarded:false, quoted:false,
  });
  expect(result).toEqual({skipped:true,reason:"INTEGRACAO_DESATIVADA"});
  expect(db.rpc).not.toHaveBeenCalled();
  expect(db.from).not.toHaveBeenCalled();
});
