import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const schema = z.object({
  phoneNumberId: z.string().trim().min(3).max(64),
  wabaId: z.string().trim().max(64).optional().default(""),
  connectionMode: z
    .enum(["cloud_api", "cloud_coexistence", "qr_bridge_inbound"])
    .optional()
    .default("cloud_api"),
  coexistenceEnabled: z.boolean().optional().default(false),
  providerInstanceId: z.string().trim().max(80).optional().default(""),
  displayPhoneNumber: z.string().trim().max(30).optional().default(""),
});

export type { WhatsAppAuthContext } from "./whatsapp.server";

export const linkWhatsAppNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => schema.parse(d))
  .handler(async ({ data, context }) => {
    const { executeLinkWhatsAppNumber } = await import("./whatsapp.server");
    return executeLinkWhatsAppNumber(context, data);
  });

export const disconnectWhatsAppNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { executeDisconnectWhatsAppNumber } = await import("./whatsapp.server");
    return executeDisconnectWhatsAppNumber(context);
  });

export const manageQrConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((value: unknown) => z.enum(["connect", "refresh", "status", "disconnect"]).parse(value))
  .handler(async ({data, context}) => (await import("./evolution.server")).manageQr(context, data));

export const isWhatsAppQueueBlocked = createServerFn({ method: "GET" }).handler(async () => {
  const { whatsAppQueueBlocked } = await import("./whatsapp-environment");
  return whatsAppQueueBlocked();
});
