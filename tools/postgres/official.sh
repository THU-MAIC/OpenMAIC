#!/usr/bin/env bash
# Data directories must stay interchangeable with a complete build of the same official source.
# Usage: bash tools/postgres/official.sh <package> <build directory> <stopped cluster.sh lab>
set -euo pipefail
source "$(dirname "$0")/server.sh"
ours=$1/bin
build=$2
lab=$3
work=$lab/official
official=$work/server/bin
mkdir "$work" "$work/server"
if [[ -n $windows ]]; then
  # The build that postgresql.org offers for Windows.
  curl --fail --silent --show-error --retry 3 --output "$work/official.zip" \
    https://get.enterprisedb.com/postgresql/postgresql-16.16-1-windows-x64-binaries.zip
  echo "5c0d06f3d26a929ecb36dd931409f1e51a4181355794a259b90aae8bffc57a9f  $work/official.zip" | sha256sum -c -
  # The tar of Windows itself reads zip files.
  "$(cygpath "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$work/official.zip")" \
    -C "$(cygpath -w "$work")" pgsql/bin pgsql/lib pgsql/share
  mv "$work"/pgsql/* "$work/server/"
else
  tar -xjf "$build/postgresql-16.16.tar.bz2" -C "$work"
  (
    cd "$work/postgresql-16.16"
    # Optional host libraries do not change the format of these directories.
    ./configure --quiet --prefix="$work/server" --without-icu --without-readline --without-zlib
    make -s -j4
    make -s install
  ) > "$work/build.log" 2>&1 || { tail -50 "$work/build.log"; exit 1; }
fi

PGHOST=$(server_host "$lab")
PGPASSWORD=$(cat "$lab/password")
export PGHOST PGPASSWORD PGPORT=5467 PGUSER=pgtest PGDATABASE=openmaic
running=
stop() {
  if [[ -n $running ]]; then "$ours/pg_ctl" -D "$running" -m fast -w stop > /dev/null; fi
  running=
}
trap stop EXIT
start() {
  stop
  running=$2
  "$1/pg_ctl" -D "$2" -l "$work/log" -w start > /dev/null \
    -o "$(server_options "$lab")" || { cat "$work/log"; exit 1; }
}
sql() { "$official/psql" -X -q -At -v ON_ERROR_STOP=1 "$@" | tr -d '\r'; }
# A fixed key keeps dumps of equal databases byte for byte equal.
dump() { "$official/pg_dump" --restrict-key=compat -f "$work/$2.sql" "$1"; }
# PostgreSQL drops redundant parentheses from restored CHECK constraints, so ignore those.
same() { cmp <(tr -d '()' < "$work/ours.sql") <(tr -d '()' < "$work/$1.sql"); }

# Create the application's tables with our server, plus rows with large values and indexes.
start "$ours" "$lab/data"
sql -d postgres -c 'CREATE DATABASE openmaic'
# The launcher's own migration entry accepts only its private socket.
DATABASE_URL=$(server_url "$lab" openmaic) \
  node --import tsx --import ./eval/shared/node-conditions.mjs --input-type=module - <<'JS'
import pg from 'pg';
const load = async (path) => ((m) => m.default ?? m)(await import(path));
const { APP_SCHEMA_STORES } = await load('./lib/persistence/schema-stores.ts');
const { applySchemaMigrations } = await load('@openmaic/storage/pg-migrations');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
let count = 0;
for (const set of APP_SCHEMA_STORES) count += (await applySchemaMigrations(client, set)).length;
await client.end();
if (!count) throw new Error('Nothing was migrated');
JS
sql <<'SQL'
CREATE TABLE compat_rows (id int PRIMARY KEY, title text NOT NULL, body text, doc jsonb, at timestamptz);
INSERT INTO compat_rows SELECT n, 'École 课程 ' || n, repeat(md5(n::text), n % 400),
  jsonb_build_object('n', n, 'tags', ARRAY['a' || n % 7, 'Москва']), 'epoch'::timestamptz + n * interval '1 hour'
  FROM generate_series(1, 5000) n;
CREATE INDEX ON compat_rows (title);
CREATE INDEX ON compat_rows USING gin (doc);
SQL
dump openmaic ours

# The official server opens that directory, reads and writes it, and its dump restores.
start "$official" "$lab/data"
[[ $(sql -c "SELECT convert('\xa4a4a4e5', 'BIG5', 'EUC_TW')") == '\xc4e3c5c6' ]]
dump openmaic official
same official
sql -d postgres -c 'CREATE DATABASE restored'
sql -d restored -f "$work/ours.sql" > /dev/null
dump restored restored
same restored
"$official/vacuumdb" -q --all --full --analyze
sql -c "INSERT INTO compat_rows VALUES (0, 'official')"

# Our server opens it again, and also opens a directory created by the official server.
start "$ours" "$lab/data"
[[ $(sql -c "DELETE FROM compat_rows WHERE id = 0 RETURNING title") == official ]]
dump openmaic returned
same returned
ctype=$(sql -c 'SELECT datctype FROM pg_database WHERE datname = current_database()')
"$official/initdb" -D "$work/data" -U pgtest -E UTF8 --locale=C --lc-ctype="$ctype" --data-checksums \
  "${auth[@]}" --pwfile="$lab/password" > /dev/null
start "$official" "$work/data"
sql -d postgres -c 'CREATE DATABASE openmaic'
sql -f "$work/ours.sql" > /dev/null
start "$ours" "$work/data"
dump openmaic reverse
same reverse
echo "Official PostgreSQL 16.16 and this package open each other's data directories."
