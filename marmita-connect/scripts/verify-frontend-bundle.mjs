#!/usr/bin/env node
/**
 * MARMITA CONNECT — VERIFICAÇÃO REAL DO BUNDLE PÚBLICO DO FRONTEND (AF-11.4)
 * Examina recursivamente .output/public, .vercel/output/static e dist/client após `npm run build`.
 * - Comprova que o diretório de build existe e possui assets JS/HTML.
 * - Comprova presença de VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY quando definidas no build.
 * - Bloqueia qualquer vazamento de segredos server-side sem jamais imprimir valores de chaves.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CANDIDATES = [".output/public", ".vercel/output/static", "dist/client"];
const SCANNABLE_EXTS = new Set([".js", ".mjs", ".cjs", ".html", ".json", ".css"]);
const SERVER_ONLY_ENV_NAMES = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "GEMINI_API_KEY",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_ACCESS_TOKEN",
  "EVOLUTION_API_KEY",
  "WHATSAPP_QR_WEBHOOK_SECRET",
  "CRON_SECRET",
  "CRON_SECRET_PREVIOUS",
  "STAGING_DATABASE_URL",
];
const SB_SECRET_RE = /\bsb_secret_[A-Za-z0-9_-]{12,}\b/;

function walk(baseDir, dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(baseDir, abs, out);
    else if (ent.isFile() && SCANNABLE_EXTS.has(path.extname(ent.name).toLowerCase())) {
      const stat = fs.statSync(abs);
      if (stat.size <= 8 * 1024 * 1024) {
        out.push({ name: path.relative(baseDir, abs), content: fs.readFileSync(abs, "utf8") });
      }
    }
  }
}

let foundDir = null;
let foundLabel = null;
for (const rel of CANDIDATES) {
  const abs = path.resolve(ROOT, rel);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    foundDir = abs;
    foundLabel = rel;
    break;
  }
}

if (!foundDir) {
  console.error(
    `[FALHA AF-11.4] bundleStatus=missing_bundle: nenhum diretório de build encontrado (${CANDIDATES.join(", ")}).`,
  );
  process.exit(1);
}

const files = [];
walk(foundDir, foundDir, files);
const hasEntryAssets = files.some((f) => /\.(?:js|mjs|cjs|html)$/i.test(f.name));
if (files.length === 0 || !hasEntryAssets) {
  console.error(
    `[FALHA AF-11.4] bundleStatus=incomplete_bundle: diretório ${foundLabel} não contém assets JS/HTML.`,
  );
  process.exit(1);
}

const expectedUrl = (process.env["VITE_SUPABASE_URL"] ?? "").trim().replace(/\/$/, "");
const expectedAnon = (
  process.env["VITE_SUPABASE_ANON_KEY"] ||
  process.env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
  ""
).trim();
const literalSecrets = [
  process.env["SUPABASE_SERVICE_ROLE_KEY"],
  process.env["GEMINI_API_KEY"],
  process.env["WHATSAPP_APP_SECRET"],
  process.env["WHATSAPP_ACCESS_TOKEN"],
  process.env["EVOLUTION_API_KEY"],
  process.env["WHATSAPP_QR_WEBHOOK_SECRET"],
  process.env["CRON_SECRET"],
  process.env["CRON_SECRET_PREVIOUS"],
]
  .map((s) => (typeof s === "string" ? s.trim() : ""))
  .filter((s) => s.length >= 16);

let urlFound = false;
let anonFound = false;
const leaked = new Set();

for (const f of files) {
  if (expectedUrl && f.content.includes(expectedUrl)) urlFound = true;
  if (expectedAnon && f.content.includes(expectedAnon)) anonFound = true;
  for (const name of SERVER_ONLY_ENV_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(f.content)) leaked.add(name);
  }
  if (SB_SECRET_RE.test(f.content)) leaked.add("SB_SECRET_KEY_PATTERN");
  for (const val of literalSecrets) {
    if (f.content.includes(val)) leaked.add("FORBIDDEN_SECRET_VALUE");
  }
}

if (leaked.size > 0) {
  console.error(
    `[ERRO CRÍTICO AF-11.4] bundleStatus=secret_leaked em ${foundLabel} (indicadores: ${[...leaked].join(", ")}).`,
  );
  process.exit(1);
}

if ((expectedUrl && !urlFound) || (expectedAnon && !anonFound)) {
  console.error(
    `[FALHA AF-11.4] bundleStatus=missing_public_config em ${foundLabel} (urlFound=${urlFound}, anonKeyFound=${anonFound}).`,
  );
  process.exit(1);
}

console.log(
  `[OK AF-11.4] bundleStatus=verified dir=${foundLabel} filesScanned=${files.length} urlFound=${urlFound} anonKeyFound=${anonFound} secretsLeaked=false`,
);
