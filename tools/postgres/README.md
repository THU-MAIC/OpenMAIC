# PostgreSQL native packages

These scripts build PostgreSQL 16.16 from the [upstream tarball and checksum](https://www.postgresql.org/ftp/source/v16.16/).
Building from source lets us choose the runtime dependencies, audit the inputs and
test exactly the bytes we would install. The application does not load these builds yet.
Pull requests and merges only rehearse a release. See [Releasing](#releasing).

One reviewed patch, `remove-euc-tw-big5.patch`, is applied after the archive digest is
checked and before PostgreSQL generates its catalog headers. See [Source patch](#source-patch).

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
- The manifest from `targets.mjs`, with no scripts or dependencies. `SHA256SUMS` covers
  all other regular files, including the CycloneDX 1.6 SBOM and license files.
  The workflow summary records the archive digest and compressed size.
- The Linux images in `image.sh` are native [manylinux_2_28](https://github.com/pypa/manylinux)
  builders. The same image runs the relocation and locale smoke test on glibc 2.28.
  Both host platforms run the real storage contracts, two-pass migration and PBL suites.
- The cluster uses C ordering and a UTF-8 libc character classification locale. Both
  accented and Cyrillic case matching must work. A missing locale fails the check.

## Source patch

We do not need direct conversion between the legacy EUC_TW, BIG5 and MULE_INTERNAL
encodings, so the patch removes that module (`euc_tw_and_big5`) with its six functions
and six conversions. This reduces the code and notices we ship. Conversion between UTF8
and either BIG5 or EUC_TW lives in separate modules and is tested in both directions.
The upstream archive digest stays pinned in `build.sh`. The SBOM records the patch and
its SHA-256.

The catalog contents differ from stock PostgreSQL 16, so the patch also changes
`CATALOG_VERSION_NO` from 202307071 to 202307079. Neither server then opens a data
directory created by the other. Without this, our server would start on a stock directory
whose catalog names a library we do not ship. Move data between the two with a dump and restore.

- Keep 202307079 for every 16.x build, or existing directories stop opening after an update.
  Change it only if our catalog contents change again.
- Do not use a current date. `pg_upgrade` compares this number with format changes in later
  major versions (202502212 and 202512091 so far) and would treat our files as already converted.

## Releasing

`publish-postgres.yml` builds and tests all four packages, checks them as one set and
runs npm's dry run. Publishing takes a manual run on `main` with `dry_run` unchecked and
an approval in the `release-postgres` environment. The workflow header lists the setup it needs.

1. Bump `VERSION` in `targets.mjs` in a reviewed pull request. Published versions cannot
   be replaced, so any change to the package needs a new packaging revision.
2. After CI passes on `main`, start the workflow, compare the digests in the rehearsal
   summary, and approve the publish job.
3. The job publishes under the `candidate` tag, then compares each registry copy and its
   provenance with the archive. It fails unless all four match.
4. If it stops partway, use "Re-run failed jobs" on the same run. A new run has different
   bytes and is refused for a version that is already on npm. Do not move `latest` or
   update the application until all four packages are confirmed.

## Updating inputs

Review the upstream checksum, source patch, configure options, installed modules, license headers,
SBOM versions and dependency allowlist together. Verify both builder manifest digests
and their CPU architectures before rotating the images. The checked-in notice texts
come from the [Boost Software License](https://www.boost.org/LICENSE_1_0.txt),
[Snowball 2.2.0](https://github.com/snowballstem/snowball/blob/v2.2.0/COPYING)
and the [Unicode 15.0 data license](https://github.com/unicode-org/icu/blob/release-72-1/icu4c/LICENSE)
(first notice only). The other notices come from PostgreSQL's release sources.
Review the generated notices for each update, including the Bison skeleton exception
and the GEQO free distribution terms.
A successful build alone does not authorize distribution. The approver decides.
