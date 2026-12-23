#!/usr/bin/env bash
# Shared by the glibc floor check and host contract tests. Only use a new private directory.
set -euo pipefail
umask 077
source "$(dirname "$0")/server.sh"
bin=$1/bin
lab=$2
mkdir "$lab" "$lab/socket"
data=$lab/data
trap 'if [[ -e "$data/postmaster.pid" ]]; then "$bin/pg_ctl" -D "$data" -m fast -w stop; fi' EXIT
[[ $("$bin/postgres" -V) == 'postgres (PostgreSQL) 16.16' ]]
"$bin/postgres" -V
ctype=
for candidate in en_US.UTF-8 C.UTF-8; do
  if [[ $(LC_ALL="$candidate" locale charmap 2>/dev/null) == UTF-8 ]]; then
    ctype=$candidate
    break
  fi
done
if [[ -z $ctype ]]; then
  echo 'Install a UTF-8 locale (en_US.UTF-8 or C.UTF-8) for case-insensitive search.' >&2
  exit 1
fi
echo "Testing LC_COLLATE=C and LC_CTYPE=$ctype"
# Keep the test password off command lines.
od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$lab/password"
"$bin/initdb" -D "$data" -U pgtest -E UTF8 --locale=C --lc-ctype="$ctype" \
  --data-checksums "${auth[@]}" --pwfile="$lab/password"
"$bin/pg_ctl" -D "$data" -l "$lab/log" -w start \
  -o "$(server_options "$lab")" || { cat "$lab/log"; exit 1; }
if [[ $# == 2 ]]; then
  # Also exercise wide-character handling on the oldest supported Linux libc.
  "$bin/pg_ctl" -D "$data" -m fast -w stop
  "$bin/postgres" --single -D "$data" postgres > "$lab/output" <<'SQL'
SELECT 'search' || '-ok' WHERE 'École' ILIKE 'é%' AND 'Москва' ILIKE 'моск%';
SQL
  grep -F 'search-ok' "$lab/output"
  exit
fi
bash "$3" "$lab" "$ctype" "$bin"
