#!/usr/bin/env bash
# Kill the server while it commits rows. Every acknowledged row must survive the restart.
# Run by cluster.sh, on Windows only. PSQL names the client of a complete PostgreSQL 16.
set -euo pipefail
source "$(dirname "$0")/server.sh"
lab=$1
bin=$3
PGHOST=$(server_host "$lab")
PGPASSWORD=$(cat "$lab/password")
export PGHOST PGPASSWORD PGPORT=5467 PGUSER=pgtest PGDATABASE=postgres
sql() { "$PSQL" -X -q -At -v ON_ERROR_STOP=1 "$@" | tr -d '\r'; }

[[ $(sql <<< "SELECT 'École' ILIKE 'é%' AND 'Москва' ILIKE 'моск%'") == t ]]
sql -c 'CREATE TABLE kept (id int PRIMARY KEY, body text)'
# The server sends each notice only after the COMMIT before it has returned.
"$PSQL" -X -q > /dev/null 2> "$lab/acknowledged" <<'SQL' &
DO $$ BEGIN FOR i IN 0..10000000 LOOP
  INSERT INTO kept VALUES (i, repeat(md5(i::text), 40));
  COMMIT;
  RAISE NOTICE '%', i;
END LOOP; END $$;
SQL
writer=$!
sleep 3
taskkill //F //PID "$(head -1 "$lab/data/postmaster.pid" | tr -d '\r')"
# Without its postmaster the busy server process continues until it loses this client.
kill "$writer"
wait "$writer" || true
last=$(sed -n 's/^NOTICE: *\([0-9][0-9]*\).*/\1/p' "$lab/acknowledged" | tail -1)
((last >= 100))

# pg_ctl may mistake the old pid file for a running server, so ask the server itself.
deadline=$((SECONDS + 60))
until sql -c 'SELECT 1' > /dev/null 2>&1; do
  ((SECONDS < deadline)) || { cat "$lab/log"; exit 1; }
  "$bin/pg_ctl" -D "$lab/data" -l "$lab/log" -w start -o "$(server_options "$lab")" > /dev/null 2>&1 || true
  sleep 1
done
grep -F 'automatic recovery in progress' "$lab/log"
[[ $(sql -c "SELECT count(*) > $last AND bool_and(body = repeat(md5(id::text), 40)) FROM kept") == t ]]
echo "All $((last + 1)) acknowledged rows survived."
