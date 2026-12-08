import { createHmac, timingSafeEqual } from "node:crypto";

export function instanceKey(
  name: string,
  purpose: "callback" | "session",
  master = process.env["WHATSAPP_QR_WEBHOOK_SECRET"],
) {
  if (!master || master.length < 32)
    throw new Error(
      "Configure o segredo da ponte QR (mínimo de 32 caracteres).",
    );
  return createHmac("sha256", master)
    .update(purpose + ":" + name)
    .digest("hex");
}

export function validCallback(
  name: string,
  header: string | null,
  master: string,
) {
  if (!header || !/^[a-f0-9]{64}$/.test(header)) return false;
  return timingSafeEqual(
    Buffer.from(header),
    Buffer.from(instanceKey(name, "callback", master)),
  );
}
