#!/usr/bin/env bash
# Testa o ZIP da Missão 13.3 em um contêiner local sem acesso à rede.
set -euo pipefail
umask 077
archive=${1:?Informe o caminho do ZIP criptografado}
archive=$(realpath "$archive")
repo=$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)
app="$repo/marmita-connect"
tmp=$(mktemp -d)
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
unzip -tq "$archive" >/dev/null
printf 'SHA-256 do ZIP: '
sha256sum "$archive" | cut -d' ' -f1
python3 - "$archive" "$tmp" <<'PY'
import shutil, sys, zipfile
from pathlib import Path
with zipfile.ZipFile(sys.argv[1]) as z:
    encrypted = [i for i in z.infolist() if not i.is_dir() and
                 Path(i.filename).suffix.lower() in ('.gpg', '.pgp')]
    roles = [i for i in encrypted if 'role' in Path(i.filename).name.lower()
             or 'pape' in Path(i.filename).name.lower()]
    db = [i for i in encrypted if i not in roles]
    if len(roles) != 1 or len(db) != 1:
        sys.exit('Confira a estrutura do ZIP. São esperados um dump e um arquivo de papéis cifrados.')
    for member, name in ((roles[0], 'roles.gpg'), (db[0], 'banco.gpg')):
        with z.open(member) as src, (Path(sys.argv[2])/name).open('xb') as dst:
            shutil.copyfileobj(src, dst)
PY
# Confirma que o arquivo de papéis é legível sem publicar seu conteúdo.
gpg --decrypt "$tmp/roles.gpg" | awk '/^(CREATE|ALTER) ROLE / {ok=1} END {exit !ok}'
image=${RESTORE_IMAGE:-supabase/postgres:17.11.0.011}
pgpass=$(openssl rand -hex 32)
container=$(docker run -d --network none -e POSTGRES_PASSWORD="$pgpass" -e PGPASSWORD="$pgpass" "$image")
unset pgpass
for ((i=0; i<120; i++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U supabase_admin; then break; fi
  sleep 1
done
db() {
  local bin=$1; shift
  docker exec -i "$container" "$bin" -h 127.0.0.1 -U supabase_admin "$@"
}
# A imagem já contém papéis gerenciados. Reconciliar e verificar os atributos,
# vínculos e configurações conhecidos da origem evita recriar papéis existentes.
bash "$app/scripts/verify-restored-roles.sh" "$container" >/dev/null
db createdb -T template0 marmita_restore
if ! gpg --decrypt "$tmp/banco.gpg" | db pg_restore --single-transaction --exit-on-error -d marmita_restore 2>"$tmp/restore.log"; then
  echo 'O pg_restore falhou. Recuperação não comprovada.' >&2
  exit 1
fi
# Compara as linhas COPY e os valores das sequências sem exportar dados de clientes.
data_digest() {
  LC_ALL=C awk 'r && $0=="\\." {r=0;next} r {print t "\t" $0;next}
    /^COPY .* FROM stdin;$/ {t=$2;r=1;print "TABLE\t" t} /^SELECT pg_catalog.setval\(/ {print}' |
    python3 -c 'import hashlib, sys; write = sys.stdout.write
for row in sys.stdin.buffer: write(hashlib.sha256(row).hexdigest() + "\n")' |
    LC_ALL=C sort -T "$tmp" | sha256sum
}
gpg --decrypt "$tmp/banco.gpg" | docker exec -i "$container" pg_restore --data-only -f - | data_digest > "$tmp/source.digest"
db pg_dump --data-only marmita_restore | data_digest > "$tmp/restored.digest"
cmp "$tmp/source.digest" "$tmp/restored.digest"
for f in "$app"/drizzle/migrations/00{0[0-9],1[0-9],2[0-3]}_*.sql; do sha256sum "$f"; done | cut -d' ' -f1 > "$tmp/git.hashes"
test "$(wc -l < "$tmp/git.hashes")" -eq 24
db psql -XAt -v ON_ERROR_STOP=1 -d marmita_restore -c 'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at,id' > "$tmp/restored.hashes"
cmp "$tmp/git.hashes" "$tmp/restored.hashes"
db psql -Xq -v ON_ERROR_STOP=1 -d marmita_restore <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM auth.users) OR NOT EXISTS (SELECT FROM public.companies) THEN
    RAISE EXCEPTION 'Faltam usuários ou empresas no banco restaurado';
  END IF;
  IF EXISTS (SELECT FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id WHERE u.id IS NULL) THEN
    RAISE EXCEPTION 'Perfil sem usuário correspondente';
  END IF;
END $$;
SQL
echo 'RESTAURACAO_VALIDADA: dados, sequências, autenticação no banco, papéis e 24 hashes conferidos.'
