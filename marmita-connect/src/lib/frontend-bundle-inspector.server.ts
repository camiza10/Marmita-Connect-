import fs from "node:fs";
import path from "node:path";
import {
  verifyBuiltFrontendBundleContent,
  type BuiltBundleVerificationResult,
} from "./frontend-config-diagnostics";

const DEFAULT_PUBLIC_BUNDLE_CANDIDATES = [
  ".output/public",
  ".vercel/output/static",
  "dist/client",
] as const;

const SCANNABLE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".html", ".json", ".css"]);
const MAX_FILE_BYTES = 8 * 1024 * 1024;

function walkFilesRecursive(baseDir: string, currentDir: string, out: Array<{ name: string; content: string }>) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(currentDir, ent.name);
    if (ent.isDirectory()) {
      walkFilesRecursive(baseDir, abs, out);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (!SCANNABLE_EXTENSIONS.has(ext)) continue;
      const stat = fs.statSync(abs);
      if (stat.size > MAX_FILE_BYTES) continue;
      const rel = path.relative(baseDir, abs);
      out.push({ name: rel, content: fs.readFileSync(abs, "utf8") });
    }
  }
}

/**
 * CORREÇÃO AF-11.4:
 * Examina recursivamente os diretórios reais de build do frontend (`.output/public`,
 * `.vercel/output/static`, `dist/client`) em disco e invoca `verifyBuiltFrontendBundleContent`.
 * Nunca imprime segredos nem aceita diretório ausente como sucesso.
 */
export function inspectBuiltFrontendBundleFromDisk(options?: {
  rootDir?: string;
  candidateDirs?: readonly string[];
  env?: Record<string, string | undefined>;
}): BuiltBundleVerificationResult {
  const rootDir = options?.rootDir ?? process.cwd();
  const env = options?.env ?? process.env;
  const candidates = options?.candidateDirs ?? DEFAULT_PUBLIC_BUNDLE_CANDIDATES;

  let existingDir: string | null = null;
  let existingLabel: string | null = null;
  for (const rel of candidates) {
    const abs = path.resolve(rootDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      existingDir = abs;
      existingLabel = rel;
      break;
    }
  }

  const forbiddenSecrets = [
    env["SUPABASE_SERVICE_ROLE_KEY"],
    env["GEMINI_API_KEY"],
    env["WHATSAPP_APP_SECRET"],
    env["WHATSAPP_ACCESS_TOKEN"],
    env["EVOLUTION_API_KEY"],
    env["WHATSAPP_QR_WEBHOOK_SECRET"],
    env["CRON_SECRET"],
    env["CRON_SECRET_PREVIOUS"],
  ].filter((v): v is string => typeof v === "string" && v.trim().length >= 16);

  const expectedPublicUrl = (env["VITE_SUPABASE_URL"] ?? "").trim();
  const expectedPublicAnonKey = (
    env["VITE_SUPABASE_ANON_KEY"] ||
    env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
    ""
  ).trim();

  if (!existingDir) {
    return verifyBuiltFrontendBundleContent([], {
      bundleDirectory: null,
      directoryExists: false,
      publicUrl: expectedPublicUrl,
      publicAnonKey: expectedPublicAnonKey,
      forbiddenSecrets,
    });
  }

  const files: Array<{ name: string; content: string }> = [];
  walkFilesRecursive(existingDir, existingDir, files);

  return verifyBuiltFrontendBundleContent(files, {
    bundleDirectory: existingLabel,
    directoryExists: true,
    publicUrl: expectedPublicUrl,
    publicAnonKey: expectedPublicAnonKey,
    forbiddenSecrets,
  });
}
