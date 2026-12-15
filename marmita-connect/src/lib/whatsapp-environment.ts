type Env = Record<string, string | undefined>;

export const sharedQueueMessage =
  "WhatsApp pausado neste Preview. Para receber mensagens ou conectar um número pela Meta, configure um Supabase exclusivo de homologação.";

export function isWhatsAppPreview(env: Env) {
  const target = env["VERCEL_ENV"] || env["VERCEL_TARGET_ENV"];
  if (target) return target !== "production" && target !== "development";
  return Boolean(
    env["VERCEL"] ||
    env["VERCEL_URL"] ||
    env["VERCEL_REGION"] ||
    env["VERCEL_BRANCH_URL"],
  );
}

// Registra só a referência pública validada no build para conferir também o destino do navegador.
export function previewDatabase(env: Env): string | null {
  const stage = env["STAGING_PROJECT_REF"] ?? "";
  const prod = env["PRODUCTION_PROJECT_REF"] ?? "";
  if (
    !/^[a-z0-9]{20}$/.test(stage) ||
    !/^[a-z0-9]{20}$/.test(prod) ||
    stage === prod ||
    stage === "aphheooljbmldpjeyuim"
  )
    return null;
  const url = "https://" + stage + ".supabase.co";
  const browser = env["VITE_SUPABASE_URL"];
  const server = env["SUPABASE_URL"] || browser;
  return [browser, server].every(
    (value) => value === url || value === url + "/",
  )
    ? stage
    : null;
}

declare const __WHATSAPP_PREVIEW_DATABASE__: string | null | false;

// false indica build fora de Preview; null indica Preview sem isolamento comprovado.
const build =
  typeof __WHATSAPP_PREVIEW_DATABASE__ === "undefined"
    ? false
    : __WHATSAPP_PREVIEW_DATABASE__;

export function verifyPreviewCallback(origin: string, env: Env = process.env) {
  if (build === false && !isWhatsAppPreview(env)) return;
  const hosts = [env["VERCEL_BRANCH_URL"], env["VERCEL_URL"]].filter(Boolean);
  if (!hosts.some((host) => origin === "https://" + host)) {
    throw new Error(
      "MARMITA_PUBLIC_ORIGIN precisa apontar para a URL desta branch ou deste deploy de Preview.",
    );
  }
}

export function whatsAppQueueBlocked(env: Env = process.env) {
  if (build === null) return true;
  if (build !== false) return previewDatabase(env) !== build;
  return isWhatsAppPreview(env) && previewDatabase(env) === null;
}

export function requireWhatsAppQueue() {
  if (whatsAppQueueBlocked()) throw new Error(sharedQueueMessage);
}
