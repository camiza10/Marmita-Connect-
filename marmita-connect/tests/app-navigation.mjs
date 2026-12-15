import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const origin = new URL(process.env.TEST_APP_URL);
assert.ok(
  ["127.0.0.1", "localhost"].includes(origin.hostname),
  "Use o aplicativo de ensaio local.",
);
const blocked = process.env.TEST_SHARED_PREVIEW === "1";
const routes = [
  ["WhatsApp", "/whatsapp", "Integração do WhatsApp Business"],
  ["Fiado", "/fiado", "Cobranças"],
  ["Relatórios", "/relatorios", "Relatórios"],
  ["Painel", "/painel", "Resumo de hoje"],
];
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    const ctx = await browser.newContext({
      viewport,
      timezoneId: "America/Sao_Paulo",
      locale: "pt-BR",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    let queriedMessages = false;
    let sentAutomatically = false;
    page.on("pageerror", (error) => errors.push(error.name));
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).hostname === "graph.facebook.com" &&
        new URL(req.url()).pathname.endsWith("/messages")
      )
        sentAutomatically = true;
      if (new URL(req.url()).pathname.endsWith("/rest/v1/whatsapp_messages"))
        queriedMessages = true;
    });
    await page.goto(new URL("/whatsapp", origin).href);
    await page.waitForURL(new URL("/", origin).href);
    await page.locator("input[type=email]").fill(process.env.TEST_EMAIL);
    await page.locator("input[type=password]").fill(process.env.TEST_PASSWORD);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await page.waitForURL(new URL("/painel", origin).href);
    const cards = page.locator(
      "section[aria-labelledby=resumo-hoje] [data-tone]",
    );
    await cards.first().waitFor();
    assert.deepEqual(
      await cards.locator("span:not(:has(svg))").allTextContents(),
      ["Total de vendas", "Total recebido", "A receber", "Marmitas vendidas"],
    );
    if (process.env.TEST_EXPECTED_CARDS) {
      assert.deepEqual(
        (await cards.locator("strong").allTextContents()).map((v) =>
          v.replace(/\s+/g, " "),
        ),
        JSON.parse(process.env.TEST_EXPECTED_CARDS),
      );
    }
    for (const title of ["Vendas pagas", "Vendas fiadas"])
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
    const themeButton = page.getByRole("button", {
      name: /^(Alternar tema|Tema escuro|Tema claro)$/,
      exact: true,
    });
    await themeButton.click();
    assert.equal(
      await page
        .locator("html")
        .evaluate((el) => el.classList.contains("dark")),
      true,
    );
    await themeButton.click();
    const navigation = page.locator("nav:visible");
    assert.deepEqual(
      (await navigation.getByRole("link").allTextContents()).map((s) =>
        s.trim(),
      ),
      ["Painel", "WhatsApp", "Fiado", "Relatórios"],
    );
    for (const [label, path, heading] of routes) {
      await page
        .locator("nav:visible")
        .getByRole("link", { name: label, exact: true })
        .click();
      await page.waitForURL(new URL(path, origin).href);
      await page.getByRole("heading", { name: heading, exact: true }).waitFor();
      if (path === "/whatsapp") {
        await page.getByRole("heading", { name: "Tabela de preços" }).waitFor();
        if (blocked) {
          await page.getByText("WhatsApp pausado", { exact: false }).waitFor();
          assert.equal(
            await page
              .getByRole("button", { name: "Salvar preços" })
              .isDisabled(),
            true,
          );
          assert.equal(
            await page
              .getByRole("heading", { name: "Ler mensagem do cliente" })
              .count(),
            0,
          );
          assert.equal(queriedMessages, false);
        } else {
          // Conta administradora local, sem uma configuração Meta externa.
          await page
            .getByText("O cadastro oficial depende da configuração", {
              exact: false,
            })
            .waitFor();
        }
      }
      if (path === "/whatsapp") {
        assert.equal(
          await page
            .locator("main > div > section, main > div > fieldset")
            .count(),
          2,
        );
        assert.equal(await page.locator("main textarea").count(), 0);
        assert.equal(
          await page
            .getByRole("button", {
              name: /interpretar|processar|registrar pedido/i,
            })
            .count(),
          0,
        );
        assert.equal(queriedMessages, false);
        if (
          !blocked &&
          viewport.width === 1440 &&
          process.env.TEST_RECEIVABLE_FLOW === "1"
        ) {
          await page.getByLabel("Marmita M").fill("18.50");
          await page
            .getByRole("button", { name: "Salvar preços", exact: true })
            .click();
          await page.getByText("Preços atualizados", { exact: true }).waitFor();
          await page.reload();
          await page.waitForFunction(
            () => Number(document.querySelector("#price-m")?.value) === 18.5,
          );
        }
      }
      if (
        process.env.TEST_ACCOUNT_CUSTOMER &&
        ["/fiado", "/relatorios"].includes(path)
      ) {
        await page
          .getByRole("main")
          .getByText(process.env.TEST_ACCOUNT_CUSTOMER, { exact: true })
          .first()
          .waitFor();
        assert.equal(
          await page
            .getByRole("main")
            .getByText(process.env.TEST_OTHER_CUSTOMER, { exact: true })
            .count(),
          0,
        );
      }
      if (path === "/fiado" && process.env.TEST_RECEIVABLE_FLOW === "1") {
        const debtor = page
          .locator("section")
          .filter({
            has: page.getByRole("heading", { name: "Cobranças", exact: true }),
          });
        assert.equal(
          await debtor.getByRole("button", { name: "Ver extrato" }).count(),
          1,
        );
        const dialog = page.getByRole("dialog");
        await debtor.getByRole("button", { name: "Ver extrato" }).click();
        await dialog
          .getByText("2 · P 0 / M 1 / G 1", { exact: true })
          .waitFor();
        const purchases = dialog
          .locator("section")
          .filter({
            has: page.getByRole("heading", { name: "Compras", exact: true }),
          })
          .getByRole("listitem");
        assert.equal(await purchases.count(), 2);
        const entries = await purchases.allTextContents();
        assert.ok(entries.every((row) => /\d{2}\/\d{2}\/\d{4}/.test(row)));
        assert.ok(entries.some((row) => /1 M/.test(row) && /17,00/.test(row)));
        assert.ok(entries.some((row) => /1 G/.test(row) && /20,00/.test(row)));
        await page.keyboard.press("Escape");
        if (viewport.width === 1440 && !blocked) {
          for (const [amount, balance] of [
            ["10", "27,00"],
            ["27", "0,00"],
          ]) {
            await debtor
              .getByRole("button", { name: "Receber", exact: true })
              .click();
            await dialog.getByLabel("Valor recebido").fill(amount);
            await dialog
              .getByRole("button", { name: "Registrar pagamento", exact: true })
              .click();
            await dialog.waitFor({ state: "hidden" });
            if (balance === "0,00")
              await debtor.getByText("Tudo quitado por aqui.").waitFor();
            else await debtor.getByText(/R\$\s*27,00/).waitFor();
          }
          await page
            .getByLabel("Nome ou telefone com DDD")
            .fill(process.env.TEST_ACCOUNT_CUSTOMER);
          await page
            .getByRole("button", { name: "Buscar", exact: true })
            .click();
          await page
            .getByRole("button", {
              name: new RegExp(process.env.TEST_ACCOUNT_CUSTOMER + " ·"),
            })
            .click();
          await dialog
            .getByText("2 · P 0 / M 1 / G 1", { exact: true })
            .waitFor();
          assert.equal(
            await dialog
              .locator("section")
              .filter({
                has: page.getByRole("heading", {
                  name: "Pagamentos",
                  exact: true,
                }),
              })
              .getByRole("listitem")
              .count(),
            2,
          );
          assert.match(
            await dialog
              .locator("dl > div")
              .filter({ hasText: "Saldo a pagar" })
              .innerText(),
            /0,00/,
          );
          await page.keyboard.press("Escape");
        }
      }
      if (path === "/relatorios" && process.env.TEST_RECEIVABLE_FLOW === "1") {
        const metric = page
          .getByText("Faturamento confirmado", { exact: true })
          .locator("..");
        await metric.getByText(/R\$\s*67,00/).waitFor();
        const originalFrom = await page
          .getByLabel("De", { exact: true })
          .inputValue();
        const originalTo = await page
          .getByLabel("Até", { exact: true })
          .inputValue();
        await page.getByLabel("De", { exact: true }).fill("2000-01-01");
        await page.getByLabel("Até", { exact: true }).fill("2000-01-01");
        await metric.getByText(/R\$\s*0,00/).waitFor();
        await page.getByLabel("Até", { exact: true }).fill(originalTo);
        await page.getByLabel("De", { exact: true }).fill(originalFrom);
        await metric.getByText(/R\$\s*67,00/).waitFor();
        const exported = page.waitForEvent("download");
        await page.getByRole("button", { name: "Pedidos CSV" }).click();
        const file = await exported;
        const csv = await readFile(await file.path(), "utf8");
        assert.ok(csv.includes(process.env.TEST_ACCOUNT_CUSTOMER));
        assert.ok(!csv.includes(process.env.TEST_OTHER_CUSTOMER));
      }
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      console.log(viewport.width, path, "OK");
    }
    if (
      process.env.TEST_RECEIVABLE_FLOW === "1" &&
      viewport.width === 1440 &&
      !blocked
    ) {
      assert.deepEqual(
        (await cards.locator("strong").allTextContents()).map((v) =>
          v.replace(/\s+/g, " "),
        ),
        ["R$ 67,00", "R$ 67,00", "R$ 0,00", "4"],
      );
    }
    for (const [legacy, to] of [
      ["/clientes", "/fiado"],
      ["/pedidos", "/painel"],
    ]) {
      await page.goto(new URL(legacy, origin).href);
      await page.waitForURL(new URL(to, origin).href);
      assert.equal(
        await page
          .getByRole("button", {
            name: /novo pedido|registrar pedido|novo cliente/i,
          })
          .count(),
        0,
      );
    }
    assert.equal(sentAutomatically, false);
    await page.reload();
    await cards.first().waitFor();
    await page
      .getByRole("button", { name: "Sair", exact: true })
      .filter({ visible: true })
      .first()
      .click();
    await page.waitForURL(new URL("/", origin).href);
    await page.goto(new URL("/pedidos", origin).href);
    await page.locator("input[type=email]").waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    assert.deepEqual(errors, []);
    console.log(
      viewport.width,
      "login, sessão após recarga, logout e bloqueio anônimo OK",
    );
    await ctx.close();
  }
} finally {
  await browser.close();
}
