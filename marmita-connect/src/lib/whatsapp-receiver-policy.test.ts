import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";

it("impede endpoints de envio e SDKs de emissão nas rotas, serviços e filas do Marmita Connect", () => {
  function inspect(dir:string):void {
    for(const item of readdirSync(dir,{withFileTypes:true})){
      const file=join(dir,item.name);
      if(item.isDirectory()){inspect(file);continue;}
      if(!/\.tsx?$/.test(file)||file.endsWith(".test.ts")) continue;
      const code=readFileSync(file,"utf8");
      expect(code,file).not.toMatch(/\/message\/send\w+|graph\.facebook\.com[^\n`"']*\/messages\b|\.(?:sendMessage|sendText|sendMedia)\s*\(|from\s+["'](?:whatsapp-web\.js|@whiskeysockets\/baileys)/i);
    }
  }
  inspect("src");
});
