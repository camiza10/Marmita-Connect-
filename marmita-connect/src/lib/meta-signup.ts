type Assets = { wabaId: string; phoneNumberId?: string };
interface FbSdk {
  init(options: {
    appId: string;
    version: string;
    xfbml: boolean;
    cookie: boolean;
  }): void;
  login(
    callback: (response: { authResponse?: { code?: string } }) => void,
    options: object,
  ): void;
}
declare global {
  interface Window {
    FB?: FbSdk;
  }
}

export function readSignupEvent(
  origin: string,
  payload: unknown,
): Assets | "cancelled" | null {
  if (
    !["https://www.facebook.com", "https://web.facebook.com"].includes(origin)
  )
    return null;
  let message;
  try {
    message = typeof payload === "string" ? JSON.parse(payload) : payload;
  } catch {
    return null;
  }
  if (!message || message.type !== "WA_EMBEDDED_SIGNUP") return null;
  if (message.event === "CANCEL" || message.event === "ERROR")
    return "cancelled";
  if (
    ![
      "FINISH",
      "FINISH_ONLY_WABA",
      "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING",
    ].includes(message.event)
  )
    return null;
  const wabaId = message.data?.waba_id;
  const phoneNumberId = message.data?.phone_number_id;
  if (typeof wabaId !== "string" || !/^\d{5,32}$/.test(wabaId)) return null;
  if (
    phoneNumberId != null &&
    (typeof phoneNumberId !== "string" || !/^\d{5,32}$/.test(phoneNumberId))
  )
    return null;
  return phoneNumberId ? { wabaId, phoneNumberId } : { wabaId };
}

let sdk: Promise<FbSdk> | undefined;
export function loadMetaSdk(appId: string, version: string) {
  if (!sdk)
    sdk = new Promise<FbSdk>((resolve, reject) => {
      const script = document.createElement("script");
      const fail = () => {
        clearTimeout(timer);
        script.remove();
        sdk = undefined;
        reject(new Error("Não foi possível carregar o cadastro da Meta."));
      };
      const timer = window.setTimeout(fail, 20000);
      script.src = "https://connect.facebook.net/pt_BR/sdk.js";
      script.async = true;
      script.onerror = fail;
      script.onload = () => {
        if (!window.FB) return fail();
        clearTimeout(timer);
        window.FB.init({ appId, version, xfbml: false, cookie: false });
        resolve(window.FB);
      };
      document.head.appendChild(script);
    });
  return sdk;
}

export function openMetaSignup(
  fb: FbSdk,
  configId: string,
  signal: AbortSignal,
) {
  return new Promise<Assets & { code: string }>((resolve, reject) => {
    let code: string | undefined;
    let assets: Assets | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      cleanup();
      reject(new Error("Cadastro interrompido. Você pode iniciar novamente."));
    };
    const finish = () => {
      if (code && assets) {
        cleanup();
        resolve({ ...assets, code });
      }
    };
    const onMessage = (event: MessageEvent) => {
      const result = readSignupEvent(event.origin, event.data);
      if (result === "cancelled") return cancel();
      if (result) {
        assets = result;
        finish();
      }
    };
    const timer = window.setTimeout(cancel, 10 * 60 * 1000);
    if (signal.aborted) return cancel();
    window.addEventListener("message", onMessage);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      fb.login(
        (response) => {
          code = response.authResponse?.code;
          if (!code) return cancel();
          finish();
        },
        {
          config_id: configId,
          response_type: "code",
          override_default_response_type: true,
          extras: {
            setup: {},
            featureType: "whatsapp_business_app_onboarding",
            sessionInfoVersion: "3",
          },
        },
      );
    } catch {
      cancel();
    }
  });
}
