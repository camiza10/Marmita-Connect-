#!/usr/bin/env bash
# ============================================================================
# MARMITA CONNECT (ARGON 4 — MISSÃO 11 / AF-02 & MISSÃO 11.3 / AF-11.4)
# GERAÇÃO DEFINITIVA DO PACKAGE-LOCK.JSON E VALIDAÇÃO REAL EM NODE.JS 22
# ============================================================================
# Regras estritas (AF-02 & AF-11.4):
#   - set -Eeuo pipefail com trap que identifica a etapa e preserva o exit code.
#   - Nunca usa npm install --force, --legacy-peer-deps ou || true em etapas críticas.
#   - Executa em ordem obrigatória:
#       1. Verificar diretório do projeto e package.json
#       2. Verificar Node.js >= 22.12.0
#       3. Verificar npm disponível
#       4. Gerar package-lock.json via npm install --package-lock-only
#       5. Verificar criação e compatibilidade do package-lock.json
#       6. Executar npm ci (e validar imutabilidade do lockfile)
#       7. Executar npm run typecheck
#       8. Executar npm test
#       9. Executar node tests/verify-missao07-af01-af11.mjs
#      10. Executar npm run build
#      11. Executar npm run verify:bundle (inspeção recursiva real do bundle público AF-11.4)
#      12. Apresentar relatório final com status individual de cada etapa
# ============================================================================

set -Eeuo pipefail

CURRENT_STAGE="inicializacao"
STEP_NODE="PENDENTE"
STEP_NPM="PENDENTE"
STEP_LOCKFILE="PENDENTE"
STEP_LOCKFILE_VERIFY="PENDENTE"
STEP_NPM_CI="PENDENTE"
STEP_TYPECHECK="PENDENTE"
STEP_TEST="PENDENTE"
STEP_VERIFY_M07="PENDENTE"
STEP_BUILD="PENDENTE"
STEP_BUNDLE_VERIFY="PENDENTE"

on_error() {
  local exit_code=$?
  echo "==================================================================" >&2
  echo "[FALHA CRÍTICA] Etapa falhou: ${CURRENT_STAGE} (exit code: ${exit_code})" >&2
  echo "==================================================================" >&2
  exit "$exit_code"
}
trap on_error ERR

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

CURRENT_STAGE="1. Verificação do diretório do projeto e package.json"
if [ ! -f "$ROOT_DIR/package.json" ]; then
  echo "[ERRO] package.json não encontrado em $ROOT_DIR." >&2
  exit 1
fi

ART_DIR="${BOOTSTRAP_ARTIFACT_DIR:-/tmp/bootstrap-lockfile-artifacts}"
mkdir -p "$ART_DIR"

echo "=================================================================="
echo "1. VERIFICANDO NODE.JS >= 22.12.0 E NPM"
echo "=================================================================="
CURRENT_STAGE="2. Verificação da versão do Node.js (>= 22.12.0)"
if ! command -v node >/dev/null 2>&1; then
  echo "[BLOQUEIO AMBIENTAL] Binário 'node' não encontrado no PATH." >&2
  exit 127
fi

NODE_VER="$(node -v)"
echo "Node.js detectado : $NODE_VER"

node -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 12)) {
    console.error(`[BLOQUEIO AMBIENTAL] Node.js ${process.versions.node} detectado. Exigido Node.js >= 22.12.0.`);
    process.exit(1);
  }
  console.log(`[OK] Versão do Node.js (${process.versions.node}) atende ao requisito >= 22.12.0.`);
'
STEP_NODE="APROVADA (${NODE_VER})"

CURRENT_STAGE="3. Verificação da disponibilidade do npm"
if ! command -v npm >/dev/null 2>&1; then
  echo "[BLOQUEIO AMBIENTAL] Binário 'npm' não encontrado no PATH." >&2
  exit 127
fi
NPM_VER="$(npm -v)"
echo "npm detectado     : $NPM_VER"
STEP_NPM="APROVADA (${NPM_VER})"

echo "=================================================================="
echo "2. GERAÇÃO DO PACKAGE-LOCK.JSON (npm install --package-lock-only)"
echo "=================================================================="
CURRENT_STAGE="4. Geração do package-lock.json (npm install --package-lock-only)"
T0=$(date +%s)
npm install --package-lock-only > "$ART_DIR/npm-lockfile-generation.log" 2>&1
T1=$(date +%s)
LOCK_DUR=$((T1 - T0))
cat "$ART_DIR/npm-lockfile-generation.log"
STEP_LOCKFILE="APROVADA (${LOCK_DUR}s)"

CURRENT_STAGE="5. Verificação de existência e compatibilidade do package-lock.json"
if [ ! -s "package-lock.json" ]; then
  echo "[ERRO] package-lock.json não foi criado ou está vazio." >&2
  exit 1
fi

LOCK_SHA_BEFORE="$(sha256sum package-lock.json | awk '{print $1}')"
echo "$LOCK_SHA_BEFORE  package-lock.json" > "$ART_DIR/package-lock.sha256"
cp package-lock.json "$ART_DIR/package-lock.json"

node -e '
  const fs = require("fs");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  if (lock.name !== pkg.name) {
    throw new Error(`Divergência de name entre package.json (${pkg.name}) e package-lock.json (${lock.name})`);
  }
  if (!lock.lockfileVersion || lock.lockfileVersion < 3) {
    throw new Error(`lockfileVersion inesperado: ${lock.lockfileVersion}`);
  }
  const rootPkg = lock.packages && lock.packages[""];
  if (!rootPkg) {
    throw new Error("Entrada raiz packages[\"\"] ausente no package-lock.json");
  }
  console.log(`[OK] package-lock.json (lockfileVersion=${lock.lockfileVersion}, pacotes=${Object.keys(lock.packages || {}).length}) compatível com package.json.`);
'
STEP_LOCKFILE_VERIFY="APROVADA (SHA-256: ${LOCK_SHA_BEFORE})"

echo "=================================================================="
echo "3. INSTALAÇÃO LIMPA E REPRODUTÍVEL (npm ci)"
echo "=================================================================="
CURRENT_STAGE="6. Instalação limpa (npm ci)"
T0=$(date +%s)
npm ci > "$ART_DIR/npm-ci.log" 2>&1
T1=$(date +%s)
CI_DUR=$((T1 - T0))
cat "$ART_DIR/npm-ci.log"

LOCK_SHA_AFTER="$(sha256sum package-lock.json | awk '{print $1}')"
if [ "$LOCK_SHA_AFTER" != "$LOCK_SHA_BEFORE" ]; then
  echo "[ERRO] package-lock.json foi modificado durante npm ci ($LOCK_SHA_BEFORE -> $LOCK_SHA_AFTER)!" >&2
  exit 1
fi
echo "[OK] npm ci concluído em ${CI_DUR}s; package-lock.json inalterado ($LOCK_SHA_AFTER)."
STEP_NPM_CI="APROVADA (${CI_DUR}s)"

echo "=================================================================="
echo "4. TYPECHECK OFICIAL (npm run typecheck)"
echo "=================================================================="
CURRENT_STAGE="7. Typecheck oficial (npm run typecheck)"
T0=$(date +%s)
npm run typecheck > "$ART_DIR/typecheck.log" 2>&1
T1=$(date +%s)
TC_DUR=$((T1 - T0))
cat "$ART_DIR/typecheck.log"
STEP_TYPECHECK="APROVADA (${TC_DUR}s)"

echo "=================================================================="
echo "5. TESTES OFICIAIS (npm test)"
echo "=================================================================="
CURRENT_STAGE="8. Testes oficiais (npm test)"
T0=$(date +%s)
npm test > "$ART_DIR/vitest.log" 2>&1
T1=$(date +%s)
VT_DUR=$((T1 - T0))
cat "$ART_DIR/vitest.log"
STEP_TEST="APROVADA (${VT_DUR}s)"

CURRENT_STAGE="9. Baterias comportamentais (node tests/verify-missao07-af01-af11.mjs)"
T0=$(date +%s)
node tests/verify-missao07-af01-af11.mjs > "$ART_DIR/verify-missao07.log" 2>&1
T1=$(date +%s)
VM07_DUR=$((T1 - T0))
cat "$ART_DIR/verify-missao07.log"
STEP_VERIFY_M07="APROVADA (${VM07_DUR}s)"

echo "=================================================================="
echo "6. BUILD DE PRODUÇÃO (npm run build)"
echo "=================================================================="
CURRENT_STAGE="10. Build de produção (npm run build)"
T0=$(date +%s)
npm run build > "$ART_DIR/build.log" 2>&1
T1=$(date +%s)
BUILD_DUR=$((T1 - T0))
cat "$ART_DIR/build.log"

if [ ! -f ".output/server/index.mjs" ] && [ ! -d ".vercel/output/functions" ]; then
  echo "[ERRO] Artefato SSR esperado (.output/server/index.mjs ou .vercel/output/functions) não encontrado após npm run build!" >&2
  exit 1
fi
STEP_BUILD="APROVADA (${BUILD_DUR}s)"

echo "=================================================================="
echo "7. VERIFICAÇÃO RECURSIVA DO BUNDLE PÚBLICO (npm run verify:bundle)"
echo "=================================================================="
CURRENT_STAGE="11. Verificação recursiva do bundle público (npm run verify:bundle)"
T0=$(date +%s)
npm run verify:bundle > "$ART_DIR/verify-bundle.log" 2>&1
T1=$(date +%s)
BUNDLE_DUR=$((T1 - T0))
cat "$ART_DIR/verify-bundle.log"
STEP_BUNDLE_VERIFY="APROVADA (${BUNDLE_DUR}s)"

CURRENT_STAGE="12. Emissão do relatório final"
cat << EOF_REP > "$ART_DIR/bootstrap-lockfile-report.md"
# Relatório de Bootstrap e Validação Oficial em Node.js 22 (Missão 11.3 / AF-02 & AF-11.4)

- **Node.js:** \`$NODE_VER\`
- **npm:** \`$NPM_VER\`
- **SHA-256 do \`package-lock.json\`:** \`$LOCK_SHA_AFTER\`
- **Imutabilidade pós-\`npm ci\`:** Confirmada (\`$LOCK_SHA_BEFORE\` == \`$LOCK_SHA_AFTER\`)

| Etapa | Status |
| :--- | :--- |
| 1. Verificar Node.js >= 22.12.0 | $STEP_NODE |
| 2. Verificar npm | $STEP_NPM |
| 3. Gerar package-lock.json | $STEP_LOCKFILE |
| 4. Verificar package-lock.json | $STEP_LOCKFILE_VERIFY |
| 5. npm ci | $STEP_NPM_CI |
| 6. npm run typecheck | $STEP_TYPECHECK |
| 7. npm test | $STEP_TEST |
| 8. Baterias comportamentais | $STEP_VERIFY_M07 |
| 9. npm run build | $STEP_BUILD |
| 10. npm run verify:bundle (AF-11.4) | $STEP_BUNDLE_VERIFY |
EOF_REP

cat "$ART_DIR/bootstrap-lockfile-report.md"
echo "=================================================================="
echo "[SUCESSO] TODAS AS ETAPAS CONCLUÍDAS COM EXIT CODE 0!"
echo "=================================================================="
