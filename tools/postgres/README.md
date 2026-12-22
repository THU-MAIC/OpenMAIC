# PostgreSQL native CI artifacts

This experiment builds PostgreSQL 16.16 from the [upstream tarball and checksum](https://www.postgresql.org/ftp/source/v16.16/).
Building from source lets us choose the runtime dependencies, audit the inputs and
test exactly the bytes we would install. The application does not load these builds.
There is no registry or release step.

## Reproduce one native build

Use an unprivileged account with Node 24, pnpm 10.28.0, Python 3 and JDK 17.
Run from the repository root in a fresh checkout. The Linux build needs Docker
and binutils on the host. On macOS CI uses Xcode 16.4 (16F6). Set
`DEVELOPER_DIR=/Applications/Xcode_16.4.app/Contents/Developer` to match it.

```sh
pnpm install --frozen-lockfile
work=$(mktemp -d /tmp/pg-build.XXXXXXXX)
bash tools/postgres/build.sh "$work/build"
bash tools/postgres/verify.sh "$work/build"
```

Use a build directory without spaces (a PostgreSQL make requirement). Verification
extracts the tarball into a different directory with spaces. It starts only disposable
clusters, overwrites `PG_CONTRACT_URL` for the tests and shuts the servers down on exit.
Remove your temporary build directory after inspecting `build/postgres.tgz`.
An optional second build argument supplies a local copy of the same source archive.
The digest check still runs.

## Contents and checks

- Three programs, the server's modules including PL/pgSQL, and its share tree.
  The server uses private Unix sockets with SCRAM in these tests. It has no TLS,
  ICU or XML support. Do not expose this test server or use an existing data directory.
- An unpublished, private npm-style manifest with no scripts. `SHA256SUMS` covers
  all other regular files, including the CycloneDX 1.6 SBOM and license files.
  The workflow summary records the archive digest and compressed size.
- The Linux images in `image.sh` are native [manylinux_2_28](https://github.com/pypa/manylinux)
  builders. The same image runs the relocation and locale smoke test on glibc 2.28.
  Both host platforms run the real storage contracts, two-pass migration and PBL suites.
- The cluster uses C ordering and a UTF-8 libc character classification locale. Both
  accented and Cyrillic case matching must work. A missing locale fails the check.

## Updating inputs

Review the upstream checksum, configure options, installed modules, license headers,
SBOM versions and dependency allowlist together. Verify both builder manifest digests
and their CPU architectures before rotating the images. The checked-in notice texts
come from the [Boost Software License](https://www.boost.org/LICENSE_1_0.txt),
[Snowball 2.2.0](https://github.com/snowballstem/snowball/blob/v2.2.0/COPYING)
and the [Unicode 15.0 data license](https://github.com/unicode-org/icu/blob/release-72-1/icu4c/LICENSE)
(first notice only). The other notices come from PostgreSQL's release sources.
Review the generated notices for each update, including the Bison skeleton exception,
the GEQO free distribution terms and the attribution in the BIG5 converter.
A successful build alone does not authorize distribution.
