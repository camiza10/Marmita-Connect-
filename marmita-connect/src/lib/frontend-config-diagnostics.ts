/**
 * Diagnóstico seguro da configuração pública incorporada ao bundle do frontend (AF-03 & AF-11.4).
 * - Avalia variáveis públicas de build (`import.meta.env.VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY`)
 *   e verifica o conteúdo real dos arquivos gerados no bundle público (`.output/public`,
 *   `.vercel/output/static`, `dist/client`).
 * - Diferencia explicitamente os 5 estados obrigatórios:
 *     1. `verified`: bundle presente, completo, com configuração pública esperada e sem vazamentos.
 *     2. `missing_bundle`: diretório de build ausente (nunca interpretado como sucesso).
 *     3. `incomplete_bundle`: diretório existe, mas sem arquivos JS/HTML gerados.
 *     4. `missing_public_config`: bundle existe, mas URL pública ou chave pública esperada não foi incorporada.
 *     5. `secret_leaked`: possível vazamento de segredo exclusivamente server-side no bundle público.
 * - Nunca imprime valores de segredos ou chaves completas.
 */

export type FrontendPublicConfigDiagnostics = {
  status: "ok" | "misconfigured";
  urlPresent: boolean;
  urlValid: boolean;
  urlNotPlaceholder: boolean;
  anonKeyPresent: boolean;
  anonKeyNotPlaceholder: boolean;
  anonKeyFormatValid: boolean;
  anonKeyNotSecret: boolean;
};

export type BuiltBundleStatus =
  | "verified"
  | "missing_bundle"
  | "incomplete_bundle"
  | "missing_public_config"
  | "secret_leaked";

export type BuiltBundleVerificationResult = {
  bundleStatus: BuiltBundleStatus;
  bundleDirectory: string | null;
  filesScanned: number;
  hasEntryAssets: boolean;
  publicUrlFound: boolean;
  publicAnonKeyFound: boolean;
  secretsLeaked: boolean;
  leakedIndicators: string[];
};

export function isPlaceholderPublicValue(value: string | undefined): boolean {
  const lower = (value ?? "").trim().toLowerCase();
  return (
    !lower ||
    lower.includes("seu_projeto") ||
    lower.includes("sua_chave") ||
    lower.includes("placeholder") ||
    lower.includes("your_project") ||
    lower.includes("your-project") ||
    lower.includes("example")
  );
}

export function isValidSupabasePublicUrl(value: string | undefined): boolean {
  const s = (value ?? "").trim();
  if (!s || isPlaceholderPublicValue(s)) return false;
  try {
    const parsed = new URL(s);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isValidSupabasePublicAnonKey(value: string | undefined): boolean {
  const s = (value ?? "").trim();
  if (!s || isPlaceholderPublicValue(s)) return false;
  if (s.startsWith("sb_secret_")) return false;
  if (s.startsWith("sb_publishable_")) {
    return s.length >= 24 && !/\s/.test(s);
  }
  const parts = s.split(".");
  if (parts.length === 3 && s.startsWith("eyJ") && s.length >= 40 && !/\s/.test(s)) {
    return true;
  }
  return false;
}

export function readEmbeddedFrontendPublicEnv(): {
  viteSupabaseUrl: string;
  viteSupabaseAnonKey: string;
} {
  const metaEnv =
    typeof import.meta !== "undefined" && import.meta.env
      ? (import.meta.env as Record<string, string | undefined>)
      : {};

  const viteSupabaseUrl =
    typeof metaEnv["VITE_SUPABASE_URL"] === "string"
      ? metaEnv["VITE_SUPABASE_URL"].trim()
      : "";
  const viteSupabaseAnonKey =
    typeof metaEnv["VITE_SUPABASE_ANON_KEY"] === "string" &&
    metaEnv["VITE_SUPABASE_ANON_KEY"].trim()
      ? metaEnv["VITE_SUPABASE_ANON_KEY"].trim()
      : typeof metaEnv["VITE_SUPABASE_PUBLISHABLE_KEY"] === "string"
        ? metaEnv["VITE_SUPABASE_PUBLISHABLE_KEY"].trim()
        : "";

  return { viteSupabaseUrl, viteSupabaseAnonKey };
}

export function evaluateFrontendPublicConfig(override?: {
  viteSupabaseUrl?: string;
  viteSupabaseAnonKey?: string;
}): FrontendPublicConfigDiagnostics {
  const embedded = readEmbeddedFrontendPublicEnv();
  const url = (override?.viteSupabaseUrl ?? embedded.viteSupabaseUrl).trim();
  const anonKey = (override?.viteSupabaseAnonKey ?? embedded.viteSupabaseAnonKey).trim();

  const urlPresent = Boolean(url);
  const urlNotPlaceholder = urlPresent && !isPlaceholderPublicValue(url);
  const urlValid = isValidSupabasePublicUrl(url);

  const anonKeyPresent = Boolean(anonKey);
  const anonKeyNotPlaceholder = anonKeyPresent && !isPlaceholderPublicValue(anonKey);
  const anonKeyNotSecret = anonKeyPresent && !anonKey.startsWith("sb_secret_");
  const anonKeyFormatValid = isValidSupabasePublicAnonKey(anonKey);

  const ok =
    urlPresent &&
    urlNotPlaceholder &&
    urlValid &&
    anonKeyPresent &&
    anonKeyNotPlaceholder &&
    anonKeyNotSecret &&
    anonKeyFormatValid;

  return {
    status: ok ? "ok" : "misconfigured",
    urlPresent,
    urlValid,
    urlNotPlaceholder,
    anonKeyPresent,
    anonKeyNotPlaceholder,
    anonKeyFormatValid,
    anonKeyNotSecret,
  };
}

const SERVER_ONLY_ENV_IDENTIFIERS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "GEMINI_API_KEY",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_ACCESS_TOKEN",
  "EVOLUTION_API_KEY",
  "WHATSAPP_QR_WEBHOOK_SECRET",
  "CRON_SECRET",
  "CRON_SECRET_PREVIOUS",
  "STAGING_DATABASE_URL",
] as const;

const SB_SECRET_KEY_REGEX = /\bsb_secret_[A-Za-z0-9_-]{12,}\b/;

/**
 * CORREÇÃO AF-11.4:
 * Analisa o conteúdo dos arquivos gerados no bundle público do frontend:
 * - Trata falsos positivos: palavras genéricas como "secret" ou "token" em textos de UI/CSS
 *   NÃO disparam alerta; somente nomes exatos de variáveis server-side (word boundary),
 *   prefixos reais `sb_secret_<12+>` ou valores literais de segredos passados em `forbiddenSecrets`.
 * - Nunca retorna nem imprime o valor de nenhum segredo ou chave.
 */
export function verifyBuiltFrontendBundleContent(
  fileContents: Array<{ name: string; content: string }>,
  expected: {
    bundleDirectory?: string | null;
    directoryExists?: boolean;
    publicUrl?: string;
    publicAnonKey?: string;
    forbiddenSecrets?: string[];
  },
): BuiltBundleVerificationResult {
  if (expected.directoryExists === false) {
    return {
      bundleStatus: "missing_bundle",
      bundleDirectory: expected.bundleDirectory ?? null,
      filesScanned: 0,
      hasEntryAssets: false,
      publicUrlFound: false,
      publicAnonKeyFound: false,
      secretsLeaked: false,
      leakedIndicators: [],
    };
  }

  if (!fileContents || fileContents.length === 0) {
    return {
      bundleStatus: expected.directoryExists === true ? "incomplete_bundle" : "missing_bundle",
      bundleDirectory: expected.bundleDirectory ?? null,
      filesScanned: 0,
      hasEntryAssets: false,
      publicUrlFound: false,
      publicAnonKeyFound: false,
      secretsLeaked: false,
      leakedIndicators: [],
    };
  }

  const hasEntryAssets = fileContents.some((f) =>
    /\.(?:js|mjs|cjs|html)$/i.test(f.name),
  );
  if (!hasEntryAssets) {
    return {
      bundleStatus: "incomplete_bundle",
      bundleDirectory: expected.bundleDirectory ?? null,
      filesScanned: fileContents.length,
      hasEntryAssets: false,
      publicUrlFound: false,
      publicAnonKeyFound: false,
      secretsLeaked: false,
      leakedIndicators: [],
    };
  }

  const cleanUrl = (expected.publicUrl ?? "").trim().replace(/\/$/, "");
  const cleanAnon = (expected.publicAnonKey ?? "").trim();
  const literalSecrets = (expected.forbiddenSecrets ?? [])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s.length >= 16);

  let publicUrlFound = false;
  let publicAnonKeyFound = false;
  const leakedSet = new Set<string>();

  for (const f of fileContents) {
    const content = f.content ?? "";
    if (cleanUrl && content.includes(cleanUrl)) {
      publicUrlFound = true;
    }
    if (cleanAnon && content.includes(cleanAnon)) {
      publicAnonKeyFound = true;
    }
    for (const envName of SERVER_ONLY_ENV_IDENTIFIERS) {
      const re = new RegExp(`\\b${envName}\\b`);
      if (re.test(content)) {
        leakedSet.add(envName);
      }
    }
    if (SB_SECRET_KEY_REGEX.test(content)) {
      leakedSet.add("SB_SECRET_KEY_PATTERN");
    }
    for (const secVal of literalSecrets) {
      if (content.includes(secVal)) {
        leakedSet.add("FORBIDDEN_SECRET_VALUE");
      }
    }
  }

  const secretsLeaked = leakedSet.size > 0;
  if (secretsLeaked) {
    return {
      bundleStatus: "secret_leaked",
      bundleDirectory: expected.bundleDirectory ?? null,
      filesScanned: fileContents.length,
      hasEntryAssets,
      publicUrlFound,
      publicAnonKeyFound,
      secretsLeaked: true,
      leakedIndicators: [...leakedSet],
    };
  }

  const urlRequiredOk = !cleanUrl || publicUrlFound;
  const anonRequiredOk = !cleanAnon || publicAnonKeyFound;

  return {
    bundleStatus: urlRequiredOk && anonRequiredOk ? "verified" : "missing_public_config",
    bundleDirectory: expected.bundleDirectory ?? null,
    filesScanned: fileContents.length,
    hasEntryAssets,
    publicUrlFound,
    publicAnonKeyFound,
    secretsLeaked: false,
    leakedIndicators: [],
  };
}
