#!/usr/bin/env bash
# Execute no contêiner Supabase 17.11.0.011 antes de pg_restore, para que os
# proprietários e GRANTs de objetos do arquivo possam ser restaurados.
set -euo pipefail
container=${1:?Informe o contêiner isolado da restauração}
if [[ $(docker inspect --type container --format '{{.HostConfig.NetworkMode}}' "$container") != none ]]; then
  echo 'Use o contêiner de restauração iniciado com --network none.' >&2
  exit 1
fi
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U supabase_admin -d postgres <<'SQL'
BEGIN;
DO $$
DECLARE
  granted_role text;
  digest text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
    CREATE ROLE supabase_realtime_admin NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1;
  END IF;
  FOREACH granted_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (
      SELECT FROM pg_auth_members
      WHERE roleid = granted_role::regrole AND member = 'supabase_realtime_admin'::regrole
        AND grantor = 'supabase_admin'::regrole
    ) THEN
      EXECUTE format('GRANT %I TO supabase_realtime_admin WITH INHERIT FALSE GRANTED BY supabase_admin', granted_role);
    END IF;
  END LOOP;

  -- Configurações de sessão do papel também fazem parte do backup lógico.
  ALTER ROLE supabase_realtime_admin SET search_path TO public, extensions, realtime;
  ALTER ROLE supabase_admin SET search_path TO "$user", public, auth, extensions;
  ALTER ROLE supabase_admin SET statement_timeout TO '0';
  ALTER ROLE supabase_admin SET log_statement TO 'none';

  WITH roles AS (
    SELECT rolname::text AS name, rolsuper AS superuser, rolinherit AS inherit,
      rolcreaterole AS create_role, rolcreatedb AS create_db, rolcanlogin AS login,
      rolreplication AS replication, rolbypassrls AS bypass_rls, rolconnlimit AS connections,
      coalesce(rolvaliduntil::text, '') AS valid_until
    FROM pg_roles WHERE rolname !~ '^pg_'
  ), memberships AS (
    SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor,
      a.admin_option, a.inherit_option, a.set_option
    FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid
    JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
    WHERE m.rolname !~ '^pg_' OR r.rolname !~ '^pg_'
  )
  SELECT encode(sha256(convert_to(jsonb_build_object(
    'roles', (SELECT jsonb_agg(to_jsonb(roles) ORDER BY name COLLATE "C") FROM roles),
    'memberships', (SELECT jsonb_agg(to_jsonb(memberships)
      ORDER BY role COLLATE "C", member COLLATE "C", grantor COLLATE "C") FROM memberships)
    )::text, 'UTF8')), 'hex') INTO digest;
  -- Fotografia dos atributos e vínculos consultados na origem. Exclui senhas.
  IF digest IS DISTINCT FROM '2c23605c3e20a976e780554f47ab4aa50b237d599c10027b65f4b50a830bfb83' THEN
    RAISE EXCEPTION 'Atributos ou vínculos divergem da origem da Missão 13.3. Digest: %', digest;
  END IF;

  WITH settings AS (
    SELECT r.rolname AS role, CASE WHEN s.setdatabase = 0 THEN '*' ELSE d.datname END AS db,
      encode(sha256(convert_to(array_to_string(ARRAY(
        SELECT unnest(s.setconfig) ORDER BY 1
      ), chr(10)), 'UTF8')), 'hex') AS settings_digest
    FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
    LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname !~ '^pg_'
  )
  SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(settings)
    ORDER BY role COLLATE "C", db COLLATE "C")::text, 'UTF8')), 'hex') INTO digest FROM settings;
  IF digest IS DISTINCT FROM '679bbaae11221a49a7d3d0c822e12b170d462b217b4efba4c9d23f09b034ea62' THEN
    RAISE EXCEPTION 'Configurações de sessão dos papéis divergem da origem. Digest: %', digest;
  END IF;
END $$;
COMMIT;
SQL
