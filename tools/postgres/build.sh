#!/usr/bin/env bash
# Usage: bash tools/postgres/build.sh <new directory> [local source tarball]
set -euo pipefail
tools=$(cd "$(dirname "$0")" && pwd -P)
(umask 077 && mkdir "$1")
stage=$(cd "$1" && pwd -P)
archive=$stage/postgresql-16.16.tar.bz2
if [[ -n ${2:-} ]]; then
  cp "$2" "$archive"
else
  curl --fail --silent --show-error --retry 3 --output "$archive" \
    https://ftp.postgresql.org/pub/source/v16.16/postgresql-16.16.tar.bz2
fi
cd "$stage"
echo '9d5cd8633043b75740d5d59749c6b7365e6aeb53c47098b1a5e80bb18f87881a  postgresql-16.16.tar.bz2' |
  $(command -v sha256sum || echo shasum -a 256) -c -
tar -xjf "$archive"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64|Darwin-x86_64)
    bash "$tools/compile.sh"
    ;;
  Linux-x86_64|Linux-aarch64)
    image=$(bash "$tools/image.sh")
    docker run --rm --network none --user "$(id -u):$(id -g)" \
      -v "$tools:/tools:ro" -v "$stage:/build" -w /build "$image" bash /tools/compile.sh
    ;;
  MINGW*-x86_64)
    powershell -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$tools/compile.ps1")" \
      "$(cygpath -w "$stage")"
    ;;
  *) echo "Unsupported native build host" >&2; exit 1 ;;
esac
node "$tools/package.mjs"
