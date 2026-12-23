# PostgreSQL 16 for OpenMAIC

A minimal native build of [PostgreSQL](https://www.postgresql.org/) 16.16 for
[OpenMAIC](https://github.com/THU-MAIC/OpenMAIC) databases on one computer. It contains
`postgres`, `initdb` and `pg_ctl`, without TLS, ICU or client tools. It is not a general
PostgreSQL distribution. Do not expose this server to a network.

It is built from the official source archive with one patch, which removes the direct
EUC_TW, BIG5 and MULE_INTERNAL conversions. Data directories are therefore not
interchangeable with other PostgreSQL 16 servers. Use a dump and restore to move data.

- Build scripts and the patch: [tools/postgres](https://github.com/THU-MAIC/OpenMAIC/tree/main/tools/postgres)
- Components and source digest: `sbom.cdx.json`
- Terms: `LICENSE` and `THIRD_PARTY_NOTICES.txt`. Some components carry their own terms.
  Read both before redistributing.
