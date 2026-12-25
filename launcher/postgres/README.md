# Managed local PostgreSQL

Use Node 24 as a non-root user on a local filesystem. `package.ts` finds and checks
the installed PostgreSQL package. Its bin directory has postgres, initdb and pg_ctl.
On macOS we prefer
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

This module does not select a database, supervise application processes or run
migrations.

## Windows

`platform.ts`, `socket.ts` and `loopback.ts` hold every difference between the systems.
macOS and Linux keep the private socket. On Windows 10 version 1903 or later:

- Node cannot open Unix sockets, so the server listens on 127.0.0.1 only, on a new free
  port at every start. Other accounts of the computer can reach that port, but cannot log
  in without the random SCRAM passwords. We only connect while the port belongs to the
  recorded server process. The passwords are in `keys` and in the environment of the
  application's processes, never in arguments or logs.
- Node reports no owner or permissions, so we use the access lists. A new home is left to
  this account, the system and its administrators, and everything in it takes that over.
  Any other account in the lists of the home, the instance and its directories, the `keys`
  or the parent of a backup stops the start. The message has the commands that correct
  it. The checkout itself can be anywhere.
- `postgres` refuses administrator rights, so `pg_ctl` starts it and drops them first.
  For two seconds after a server is killed, `pg_ctl` can report its old PID file as a
  successful start. We wait for a file with the new port instead.
- Busy processes of a killed server do not notice that it is gone. They keep its shared
  memory, without which PostgreSQL cannot start, and `server.log`. We say so and wait for
  that file for up to two minutes.
- There are no signals. The launcher stops on Ctrl-C, when its terminal closes and when
  its parent disconnects. If it is killed, Windows ends the Runtime and Next.js too.
  PostgreSQL survives, and the next start retires it as on the other systems.
