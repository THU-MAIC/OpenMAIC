#!/usr/bin/env bash
# Run in an empty staging directory, on macOS or inside the pinned Linux builder.
set -euo pipefail
export LC_ALL=C
stage=$(pwd -P)
source_dir=$stage/postgresql-16.16
cd "$source_dir"
if [[ $(uname) == Darwin ]]; then
  export PATH=/usr/bin:/bin:/usr/sbin:/sbin MACOSX_DEPLOYMENT_TARGET=13.5
  # Clang uses SDKROOT directly. Suppress the redundant -isysroot path that
  # PostgreSQL otherwise embeds in its pg_config() output.
  SDKROOT=$(xcrun --sdk macosx --show-sdk-path)
  export SDKROOT PG_SYSROOT=none CC=clang
else
  [[ $(getconf GNU_LIBC_VERSION) == 'glibc 2.28' ]]
  export CC=gcc
fi
"$CC" --version | head -1
# A fixed virtual prefix keeps local build paths out of pg_config and the binaries.
# SSL is opt-in. Do not pass --without-ssl (configure rejects it in 16).
./configure --quiet --prefix=/openmaic-pg --disable-rpath --disable-nls \
  --without-icu --without-readline --without-zlib --without-libxml --without-libxslt
if grep -E '^#define (USE_(ICU|OPENSSL|LIBXML|LIBXSLT)|HAVE_LIB(READLINE|Z)|ENABLE_NLS) ' src/include/pg_config.h; then
  exit 1
fi

# Build only server support, initdb, pg_ctl and the modules initdb provisions.
# Link the frontend archive so initdb never looks for a host libpq.
make -s -j4 -C src/backend generated-headers
# The variable reference is expanded by make.
# shellcheck disable=SC2016
archive='libpq=$(libpq_builddir)/libpq.a'
for dir in port common timezone backend backend/utils/mb/conversion_procs backend/snowball \
           interfaces/libpq fe_utils bin/initdb bin/pg_ctl pl/plpgsql/src; do
  make -s -j4 -C "src/$dir" "$archive"
  case "$dir" in
    port|common|interfaces/libpq|fe_utils) ;;
    *) make -s -C "src/$dir" "$archive" DESTDIR="$stage" install ;;
  esac
done
mkdir "$stage/package"
cd "$stage/openmaic-pg"
mv bin lib share "$stage/package/"
# We do not use this conversion module. The source and the catalogs stay stock.
rm "$stage"/package/lib/postgresql/euc_tw_and_big5.*
