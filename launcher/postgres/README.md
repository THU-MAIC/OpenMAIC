# Managed local PostgreSQL (test entry only)

Use Node 24 as a non-root user on a local filesystem. Supply a trusted PostgreSQL
16 bin directory containing postgres, initdb and pg_ctl. On macOS we prefer
en_US.UTF-8. On glibc (including 2.28) we try en_US.UTF-8 or en_US.utf8, then
C.UTF-8 or C.utf8 where installed. Availability is probed, never inferred from
the libc version. Ordering is C. Before publishing a new cluster we test accented
Latin and Russian ILIKE. Restart requires the recorded character locale.
If missing, check locale -a, restore the OS language pack or generate that locale.
Never silently switch to C character classification or reinitialize a cluster.

After installing dependencies, run from the repository root:

    OPENMAIC_TEST_PG_BIN=/absolute/path/to/bin pnpm exec vitest run tests/launcher/instance.pg.test.ts

The caller supplies a dedicated canonical 0700 home under a trusted parent.
Never use network or synchronized storage. Create and restore require an empty
home. The SQLite file is only an exclusive management lock. Never remove it.
The instance subdirectory contains the cluster, private keys, attachments and
checkpoints. Keep the lock until all clients disconnect and stop completes.
Configuration files and keys are checked for accidental changes. This does
not defend against a malicious user who can rewrite the entire account.

Back up only after stopping. Supply a fresh destination under a private parent.
Restore only from an offline, trusted copy on the same machine and architecture.
Use the original external secret if configured. External objects need separate
backups. Interrupted staging directories are preserved. Inspect the private
server log and process identity before attempting recovery. Keep the original
intact and restore a verified backup into a separate empty home if necessary.
Do not delete PID files, run resetwal, or start a second server by hand.

This module does not select a database, resolve packages, supervise application
processes, run migrations or change the application startup path.
