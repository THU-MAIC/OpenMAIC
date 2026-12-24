# PostgreSQL native packages

These scripts build PostgreSQL 16.16 from the [upstream tarball and checksum](https://www.postgresql.org/ftp/source/v16.16/).
Building from source lets us choose the runtime dependencies, audit the inputs and
test exactly the bytes we install. The application uses the versions in the root
`package.json`. Pull requests and merges only rehearse a release. See [Releasing](#releasing).

The source is unmodified. The package leaves out one module we do not use. See
[Data directory compatibility](#data-directory-compatibility).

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

### Windows

Run the same commands in Git Bash on Windows 10 version 1903 or later. You need Visual Studio
2022 with the C++ workload, Strawberry Perl in its default directory, and Python as `python3`.
`postgres-windows.yml` also runs the launcher on a build of this package.

- `compile.ps1` uses PostgreSQL's own `src/tools/msvc` scripts, because its Meson build does not
  accept release archives. PostgreSQL 17 removed those scripts.
- The package needs no Visual C++ redistributable. The small compiler runtime is linked in, and
  the C runtime is part of Windows. A security update of the compiler runtime therefore needs a
  new packaging revision.
- `utf8.manifest` selects UTF-8 for file names. Without it, PostgreSQL cannot open a directory
  whose name is outside the system code page. A user's profile can have such a name.
- Node cannot open Unix sockets on Windows, so the test server listens on 127.0.0.1 only and
  requires a random SCRAM password.
- `postgres.exe` refuses to run with administrator rights. `pg_ctl` drops them first.
- `crash.sh` kills a server while it commits rows and checks that every acknowledged row is there
  after a restart. CI repeats it as a standard user with a non-ASCII name and profile path.
- The programs are not signed. Smart App Control in Windows 11 may block unsigned programs that
  Microsoft does not know. We have not tested that.

## Contents and checks

- Three programs, the server's modules including PL/pgSQL, and its share tree.
  The server uses private Unix sockets with SCRAM in these tests, or loopback TCP on
  Windows. It has no TLS, ICU or XML support. Do not expose this test server or use an existing data directory.
- The manifest from `targets.mjs`, with no scripts or dependencies. `SHA256SUMS` covers
  all other regular files, including the CycloneDX 1.6 SBOM and license files.
  The workflow summary records the archive digest and compressed size.
- The Linux images in `image.sh` are native [manylinux_2_28](https://github.com/pypa/manylinux)
  builders. The same image runs the relocation and locale smoke test on glibc 2.28.
  All platforms run the real storage contracts, two-pass migration and PBL suites.
- The cluster uses C ordering and a UTF-8 libc character classification locale. Both
  accented and Cyrillic case matching must work. A missing locale fails the check.

## Data directory compatibility

Users must be able to open their data with an official PostgreSQL 16 server, with or without
our packages. We therefore keep the stock source, system catalogs and catalog version (202307071).
Do not patch any of them. `official.sh` builds a complete server from the same archive and checks
that each server opens, reads and dumps a data directory created by the other. On Windows it
downloads the build that postgresql.org offers instead.

`compile.sh` and `compile.ps1` leave out the `euc_tw_and_big5` module, which converts directly between the legacy
EUC_TW, BIG5 and MULE_INTERNAL encodings. The catalogs still list its six functions, as in every
PostgreSQL 16 database. Calling one on our server fails with `could not access file` and ends only
that statement. A connection that needs one, such as a BIG5 client of an EUC_TW database, is refused.
We create UTF8 databases, and conversion between UTF8 and either encoding works. The checks
accept only these six missing functions.

- An official server must run on the same platform, use the default 8 kB block size, and have the
  UTF-8 locale that the cluster uses (`en_US.UTF-8` or `C.UTF-8`).
- `pg_upgrade` needs the `bin` directory of a complete PostgreSQL 16, because we do not ship
  `pg_controldata` and `pg_resetwal`.
- Our server cannot use everything an official server may have written. It does not open databases
  with the ICU locale provider. ICU collations, LZ4 compressed values and extensions other than
  PL/pgSQL fail when they are used.

## Releasing

`publish-postgres.yml` builds and tests all packages, checks them as one set and
runs npm's dry run. Publishing takes a manual run on `main` with `dry_run` unchecked and
an approval in the `release-postgres` environment. The workflow header lists the setup it needs.

1. Bump `VERSION` in `targets.mjs` in a reviewed pull request. Published versions cannot
   be replaced, so any change to the package needs a new packaging revision.
2. After CI passes on `main`, start the workflow, compare the digests in the rehearsal
   summary, and approve the publish job.
3. The job publishes under the `candidate` tag, then compares each registry copy and its
   provenance with the archive. It fails unless all of them match.
4. If it stops partway, use "Re-run failed jobs" on the same run. A new run has different
   bytes and is refused for a version that is already on npm. Do not move `latest` or
   update the application until all packages are confirmed.
5. Install the new version in another pull request: update the root `package.json` and its
   lock file, and `tests/launcher/package.test.ts`. Both name the last published version until then.

## Updating inputs

Review the upstream checksum, omitted module, configure options, installed modules, license headers,
SBOM versions and dependency allowlist together. Verify both builder manifest digests
and their CPU architectures before rotating the images. The checked-in notice texts
come from the [Boost Software License](https://www.boost.org/LICENSE_1_0.txt),
[Snowball 2.2.0](https://github.com/snowballstem/snowball/blob/v2.2.0/COPYING)
and the [Unicode 15.0 data license](https://github.com/unicode-org/icu/blob/release-72-1/icu4c/LICENSE)
(first notice only). The other notices come from PostgreSQL's release sources.
Review the generated notices for each update, including the Bison skeleton exception
and the GEQO free distribution terms.
A successful build alone does not authorize distribution. The approver decides.
