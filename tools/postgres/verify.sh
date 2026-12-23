#!/usr/bin/env bash
# Exercise exactly the archived files, including names containing spaces.
set -euo pipefail
tools=$(cd "$(dirname "$0")" && pwd -P)
source "$tools/server.sh"
build=$(cd "$1" && pwd -P)
lab=$(mktemp -d /tmp/pg-contract.XXXXXXXX)
cleanup() {
  if [[ -e "$lab/host/data/postmaster.pid" ]]; then
    echo "PostgreSQL has not stopped. Keeping $lab for inspection." >&2
    return 1
  fi
  rm -rf "$lab"
}
trap cleanup EXIT
# Install the archive as a user would, so npm's os, cpu and libc checks run too.
app="$lab/relocated tree"
if [[ -n $windows ]]; then app="$lab/relocated $cjk"; fi
mkdir "$app"
npm install --prefix "$app" --cache "$lab/npm" --offline --ignore-scripts --no-audit --no-fund \
  "$build/postgres.tgz"
package=node_modules/@openmaic/pg16-$(node -p 'process.platform + "-" + process.arch')
root=$app/$package
node "$tools/check-tree.mjs" "$root" "$build"

if [[ $(uname) == Linux ]]; then
  # Check the actual glibc floor as well as the runner's newer libc.
  # initdb needs a passwd entry even when the process already has an unprivileged uid.
  docker run --rm --network none --user "$(id -u):$(id -g)" \
    -v /etc/passwd:/etc/passwd:ro -v "$tools:/tools:ro" -v "$lab:/lab" \
    "$(bash "$tools/image.sh")" bash /tools/cluster.sh "/lab/relocated tree/$package" /lab/floor
fi
bash "$tools/cluster.sh" "$root" "$lab/host" "$tools/contracts.sh"
# Users must be able to open their data with an official server.
bash "$tools/official.sh" "$root" "$build" "$lab/host"

if [[ -n $windows ]]; then
  client=$lab/host/official/server/bin
  PSQL=$client/psql bash "$tools/cluster.sh" "$root" "$lab/crash $cjk" "$tools/crash.sh"
  # The same as a standard user. This creates an account, so CI has to ask for it.
  if [[ -n ${PG_TEST_ACCOUNT:-} ]]; then
    pwsh -NoProfile -File "$(cygpath -w "$tools/account.ps1")" "$(cygpath -w "$root")" "$(cygpath -w "$client")"
  fi
fi
