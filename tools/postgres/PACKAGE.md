# PostgreSQL 16 for OpenMAIC

A minimal native build of [PostgreSQL](https://www.postgresql.org/) 16.16 for
[OpenMAIC](https://github.com/THU-MAIC/OpenMAIC) databases on one computer. It contains
`postgres`, `initdb` and `pg_ctl`, without TLS, ICU or client tools. It is not a general
PostgreSQL distribution. Do not expose this server to a network. The programs are not signed
with a certificate.

It is built from the unmodified official source. A complete PostgreSQL 16 server on the same
platform can open its data directories. One module we do not use is left out, so direct
conversion between EUC_TW, BIG5 and MULE_INTERNAL is unavailable. See
[Data directory compatibility](https://github.com/THU-MAIC/OpenMAIC/tree/main/tools/postgres#data-directory-compatibility)
for the details and limits.

- Build scripts: [tools/postgres](https://github.com/THU-MAIC/OpenMAIC/tree/main/tools/postgres)
- Components and source digest: `sbom.cdx.json`
- Terms: `LICENSE` and `THIRD_PARTY_NOTICES.txt`. Some components carry their own terms.
  Read both before redistributing.
