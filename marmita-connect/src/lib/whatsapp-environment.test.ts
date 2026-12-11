import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  verifyPreviewCallback,
  whatsAppQueueBlocked,
  sharedQueueMessage,
} from "./whatsapp-environment";
import { handleMetaWebhookPost } from "@/routes/api/public/whatsapp/meta-webhook";
import { handleQrWebhookPost } from "@/routes/api/public/whatsapp/qr-webhook";
import { handleDrainQueueRequest } from "@/routes/api/internal/whatsapp/drain-queue";
import { drainWhatsAppQueue } from "./whatsapp-webhook.server";
import {
  executeInterpretMessage,
  executeIgnoreWhatsAppMessage,
  executeCoalescedRetryPendingMessages,
} from "./company.server";
import { authorizeWhatsAppAdminOperation } from "./whatsapp.server";

const stage = "s".repeat(20);
const prod = "p".repeat(20);
const preview = {
  VERCEL_ENV: "preview",
  VERCEL_BRANCH_URL: "app-git-branch-team.vercel.app",
  VERCEL_URL: "app-deploy-team.vercel.app",
  PRODUCTION_PROJECT_REF: prod,
  STAGING_PROJECT_REF: stage,
  VITE_SUPABASE_URL: "https://" + stage + ".supabase.co",
};
const shared = { ...preview, SUPABASE_URL: "https://" + prod + ".supabase.co" };

afterEach(() => vi.unstubAllEnvs());

describe("isolamento da fila de WhatsApp do Preview", () => {
  it("aceita produção, execução local e Preview com ambos os clientes no staging", () => {
    expect(whatsAppQueueBlocked({})).toBe(false);
    expect(whatsAppQueueBlocked({ ...shared, VERCEL_ENV: "production" })).toBe(
      false,
    );
    expect(whatsAppQueueBlocked(preview)).toBe(false);
    expect(
      whatsAppQueueBlocked({
        ...preview,
        SUPABASE_URL: preview.VITE_SUPABASE_URL,
      }),
    ).toBe(false);
  });
  it("bloqueia destinos compartilhados, divergentes ou desconhecidos", () => {
    for (const env of [
      shared,
      { VERCEL: "1" },
      { VERCEL_ENV: "preview" },
      { ...preview, STAGING_PROJECT_REF: prod },
      { ...preview, PRODUCTION_PROJECT_REF: "" },
      {
        ...preview,
        VITE_SUPABASE_URL: shared.SUPABASE_URL,
        SUPABASE_URL: preview.VITE_SUPABASE_URL,
      },
      { ...preview, SUPABASE_URL: preview.VITE_SUPABASE_URL + ".example.org" },
      {
        ...preview,
        STAGING_PROJECT_REF: "aphheooljbmldpjeyuim",
        VITE_SUPABASE_URL: "https://aphheooljbmldpjeyuim.supabase.co",
      },
    ])
      expect(whatsAppQueueBlocked(env)).toBe(true);
  });
  it("valida o domínio de callback antes de criar uma sessão de QR", () => {
    for (const host of [preview.VERCEL_BRANCH_URL, preview.VERCEL_URL])
      expect(() =>
        verifyPreviewCallback("https://" + host, preview),
      ).not.toThrow();
    expect(() =>
      verifyPreviewCallback("https://app.vercel.app", preview),
    ).toThrow("MARMITA_PUBLIC_ORIGIN");
  });
  it("recusa webhooks e cron autenticado antes de acessar a fila ou o banco", async () => {
    const secret = "test-cron-key-with-32-or-more-characters";
    const signature =
      "sha256=" + createHmac("sha256", secret).update("{}").digest("hex");
    const db = { from: vi.fn(), rpc: vi.fn() };
    const deps = {
      env: { ...shared, CRON_SECRET: secret, WHATSAPP_APP_SECRET: secret },
      supabaseAdmin: db as never,
    };
    for (const handler of [
      handleMetaWebhookPost,
      handleQrWebhookPost,
      handleDrainQueueRequest,
    ]) {
      const request = new Request("https://example.test", {
        method: "POST",
        body: "{}",
        headers: {
          authorization: "Bearer " + secret,
          "x-hub-signature-256": signature,
        },
      });
      const response = await handler(request, deps);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe(sharedQueueMessage);
    }
    expect(db.from).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it("recusa worker, ações manuais e administração do número antes de operar", async () => {
    for (const [name, value] of Object.entries(shared)) vi.stubEnv(name, value);
    const calls = [
      () => drainWhatsAppQueue(),
      () => authorizeWhatsAppAdminOperation(null),
      () => executeInterpretMessage({} as never, {} as never),
      () => executeIgnoreWhatsAppMessage({} as never, {} as never),
      () => executeCoalescedRetryPendingMessages({} as never, {}),
    ];
    for (const call of calls)
      await expect(call()).rejects.toThrow(sharedQueueMessage);
  });
});
