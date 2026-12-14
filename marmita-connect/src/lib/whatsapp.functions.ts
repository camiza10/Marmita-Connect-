import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type { WhatsAppAuthContext } from "./whatsapp.server";

export const getMetaSignup = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { authorizeWhatsAppAdminOperation } =
      await import("./whatsapp.server");
    const { companyId } = await authorizeWhatsAppAdminOperation(context);
    const { metaSignupConfig } = await import("./meta-signup.server");
    return { companyId, config: metaSignupConfig() };
  });

export const finishMetaSignup = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({
        companyId: z.string().uuid(),
        code: z.string().min(1).max(4096),
        wabaId: z.string().regex(/^\d{5,32}$/),
        phoneNumberId: z
          .string()
          .regex(/^\d{5,32}$/)
          .optional(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { completeMetaSignup } = await import("./meta-signup.server");
    return completeMetaSignup(context, data, getRequestHeader("origin"));
  });

export const disconnectWhatsAppNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { executeDisconnectWhatsAppNumber } =
      await import("./whatsapp.server");
    return executeDisconnectWhatsAppNumber(context);
  });

export const isWhatsAppQueueBlocked = createServerFn({ method: "GET" }).handler(
  async () => {
    const { whatsAppQueueBlocked } = await import("./whatsapp-environment");
    return whatsAppQueueBlocked();
  },
);
