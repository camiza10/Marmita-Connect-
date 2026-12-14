import assert from "node:assert/strict";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = new URL(process.env.TEST_APP_URL);
assert.ok(["127.0.0.1", "localhost"].includes(origin.hostname), "Use o aplicativo de ensaio local.");
const blocked = process.env.TEST_SHARED_PREVIEW === "1";
const routes = [
  ["Mensagens", "/whatsapp", "Integração do WhatsApp Business"],
  ["Pedidos", "/pedidos", "Pedidos"],
  ["Clientes", "/clientes", "Clientes"],
  ["Fiado", "/fiado", "Cobranças"],
  ["Relatórios", "/relatorios", "Relatórios"],
  ["Painel", "/painel", "Resumo de hoje"],
];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    const ctx = await browser.newContext({ viewport, timezoneId: "America/Sao_Paulo", locale: "pt-BR" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    let queriedMessages = false;
    page.on("pageerror", error => errors.push(error.name));
    page.on("request", req => {
      if (new URL(req.url()).pathname.endsWith("/rest/v1/whatsapp_messages")) queriedMessages = true;
    });
    await page.goto(new URL("/whatsapp", origin).href);
    await page.waitForURL(new URL("/", origin).href);
    await page.locator('input[type=email]').fill(process.env.TEST_EMAIL);
    await page.locator('input[type=password]').fill(process.env.TEST_PASSWORD);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await page.waitForURL(new URL("/painel", origin).href);
    const cards = page.locator('section[aria-labelledby=resumo-hoje] [data-tone]');
    await cards.first().waitFor();
    assert.deepEqual(await cards.locator("span:not(:has(svg))").allTextContents(),
      ["Total de vendas", "Total recebido", "A receber", "Marmitas vendidas"]);
    if (process.env.TEST_EXPECTED_CARDS) {
      assert.deepEqual((await cards.locator("strong").allTextContents()).map(v => v.replace(/\s+/g, " ")),
        JSON.parse(process.env.TEST_EXPECTED_CARDS));
    }
    for (const title of ["Vendas pagas", "Vendas fiadas"])
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
    for (const [label, path, heading] of routes) {
      await page.locator('nav:visible').getByRole("link", { name: label, exact: true }).click();
      await page.waitForURL(new URL(path, origin).href);
      await page.getByRole("heading", { name: heading, exact: true }).waitFor();
      if (path === "/whatsapp") {
        await page.getByRole("heading", { name: "Tabela de preços" }).waitFor();
        if (blocked) {
          await page.getByText("WhatsApp pausado", { exact: false }).waitFor();
          assert.equal(await page.getByRole("button", { name: "Salvar preços" }).isDisabled(), true);
          assert.equal(await page.getByRole("heading", { name: "Ler mensagem do cliente" }).count(), 0);
          assert.equal(queriedMessages, false);
        } else {
          await page.getByRole("heading", { name: "Ler mensagem do cliente" }).waitFor();
          // Conta administradora local, sem uma configuração Meta externa.
          await page.getByText("O cadastro oficial depende da configuração", { exact: false }).waitFor();
          await page.getByRole("heading", { name: "Mensagens lidas" }).waitFor();
        }
      }
      if (process.env.TEST_ACCOUNT_CUSTOMER && ["/pedidos", "/clientes", "/fiado", "/relatorios"].includes(path)) {
        await page.getByRole("main").getByText(process.env.TEST_ACCOUNT_CUSTOMER, { exact: true }).first().waitFor();
        assert.equal(await page.getByRole("main").getByText(process.env.TEST_OTHER_CUSTOMER, { exact: true }).count(), 0);
      }
      console.log(viewport.width, path, "OK");
    }
    await page.reload();
    await cards.first().waitFor();
    await page.getByRole("button", { name: "Sair", exact: true }).filter({ visible: true }).first().click();
    await page.waitForURL(new URL("/", origin).href);
    await page.goto(new URL("/pedidos", origin).href);
    await page.locator('input[type=email]').waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    assert.deepEqual(errors, []);
    console.log(viewport.width, "login, sessão após recarga, logout e bloqueio anônimo OK");
    await ctx.close();
  }
} finally {
  await browser.close();
}
