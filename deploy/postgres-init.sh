# Sourced by the official PostgreSQL entrypoint on an empty data volume.
(
  set -e
  AUTOWORKER_DISPATCHER_PASSWORD=$(cat /run/secrets/autoworker-dispatcher-db)
  AUTOWORKER_WORKER_PASSWORD=$(cat /run/secrets/autoworker-worker-db)
  test -n "$AUTOWORKER_DISPATCHER_PASSWORD" && test -n "$AUTOWORKER_WORKER_PASSWORD" || exit 1
  export AUTOWORKER_DISPATCHER_PASSWORD AUTOWORKER_WORKER_PASSWORD
  psql --no-psqlrc --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
BEGIN;
\getenv dispatcher_password AUTOWORKER_DISPATCHER_PASSWORD
\getenv worker_password AUTOWORKER_WORKER_PASSWORD
SELECT format('CREATE ROLE autoworker_dispatcher LOGIN PASSWORD %L', :'dispatcher_password') \gexec
SELECT format('CREATE ROLE autoworker_worker LOGIN PASSWORD %L', :'worker_password') \gexec
REVOKE ALL ON DATABASE autoworker FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE autoworker TO autoworker_dispatcher;
GRANT CONNECT ON DATABASE autoworker TO autoworker_worker;
COMMIT;
SQL
)
