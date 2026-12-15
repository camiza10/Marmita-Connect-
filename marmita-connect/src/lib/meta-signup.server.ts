import { verifyPreviewCallback } from "./whatsapp-environment";
import {
  authorizeWhatsAppAdminOperation,
  executeLinkWhatsAppNumber,
  type WhatsAppAuthContext,
} from "./whatsapp.server";

const graphVersion = "v25.0";

export function metaSignupConfig(env = process.env) {
  const appId = env["WHATSAPP_APP_ID"];
  const configId = env["WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID"];
  const origin = env["MARMITA_PUBLIC_ORIGIN"];
  if (
    !appId ||
    !/^\d+$/.test(appId) ||
    !configId ||
    !/^\d+$/.test(configId) ||
    !origin ||
    ![
      "WHATSAPP_APP_SECRET",
      "WHATSAPP_VERIFY_TOKEN",
      "WHATSAPP_ACCESS_TOKEN",
    ].every((k) => env[k]?.trim())
  )
    return null;
  try {
    if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
      return null;
    verifyPreviewCallback(origin, env);
    if (
      env["VERCEL_ENV"] === "production" &&
      origin !== "https://marmita-connect10.vercel.app"
    )
      return null;
  } catch {
    return null;
  }
  return { appId, configId, origin, version: graphVersion };
}

export async function completeMetaSignup(
  context: WhatsAppAuthContext,
  data: {
    code: string;
    wabaId: string;
    phoneNumberId?: string | undefined;
    companyId: string;
  },
  requestOrigin: string | undefined,
  fetchFn: typeof fetch = fetch,
) {
  const { companyId } = await authorizeWhatsAppAdminOperation(context);
  const config = metaSignupConfig();
  if (
    !config ||
    companyId !== data.companyId ||
    requestOrigin !== config.origin
  )
    throw new Error(
      "O cadastro precisa ser concluído no domínio autorizado da mesma marmitaria.",
    );
  const graph = `https://graph.facebook.com/${graphVersion}`;
  const appSecret = process.env["WHATSAPP_APP_SECRET"]!;
  const settings = await fetchFn(
    `${graph}/${config.appId}/subscriptions?fields=object,callback_url,active,fields&limit=100`,
    {
      headers: { Authorization: `Bearer ${config.appId}|${appSecret}` },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    },
  );
  const subscriptions = settings.ok ? (await settings.json()).data : null;
  const callback = config.origin + "/api/public/whatsapp/meta-webhook";
  const active =
    Array.isArray(subscriptions) &&
    subscriptions.some(
      (sub) =>
        sub.object === "whatsapp_business_account" &&
        sub.active === true &&
        sub.callback_url === callback &&
        ["messages", "smb_message_echoes"].every(
          (field) =>
            Array.isArray(sub.fields) &&
            sub.fields.some((entry: { name?: string }) => entry.name === field),
        ),
    );
  if (!active)
    throw new Error(
      "Verifique na Meta o callback deste ambiente e as assinaturas de messages e smb_message_echoes.",
    );
  const result = await fetchFn(
    `https://graph.facebook.com/${graphVersion}/oauth/access_token`,
    {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({
        client_id: config.appId,
        client_secret: appSecret,
        code: data.code,
      }),
    },
  );
  if (!result.ok)
    throw new Error(
      "A Meta recusou o código de autorização. Inicie o cadastro novamente.",
    );
  const grant = await result.json();
  if (typeof grant.access_token !== "string" || !grant.access_token)
    throw new Error("A Meta não concedeu acesso a esta conta.");
  return executeLinkWhatsAppNumber(
    context,
    {
      phoneNumberId: data.phoneNumberId ?? "",
      wabaId: data.wabaId,
      connectionMode: "cloud_coexistence",
    },
    {
      whatsappAccessToken: grant.access_token,
      fetchImpl: fetchFn,
      embeddedCompanyId: companyId,
    },
  );
}
