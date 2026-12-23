#!/usr/bin/env bash
# Exercise exactly the archived files, including names containing spaces.
set -euo pipefail
tools=$(cd "$(dirname "$0")" && pwd -P)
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
mkdir "$lab/relocated tree"
tar -xzf "$build/postgres.tgz" -C "$lab"
mv "$lab/package" "$lab/relocated tree/"
root="$lab/relocated tree/package"
node "$tools/check-tree.mjs" "$root" "$build"

if [[ $(uname) == Linux ]]; then
  # Check the actual glibc floor as well as the runner's newer libc.
  # initdb needs a passwd entry even when the process already has an unprivileged uid.
  docker run --rm --network none --user "$(id -u):$(id -g)" \
    -v /etc/passwd:/etc/passwd:ro -v "$tools:/tools:ro" -v "$lab:/lab" \
    "$(bash "$tools/image.sh")" bash /tools/cluster.sh "/lab/relocated tree/package" /lab/floor
fi
bash "$tools/cluster.sh" "$root" "$lab/host" "$tools/contracts.sh"
