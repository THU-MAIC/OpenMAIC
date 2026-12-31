# Launcher

`pnpm dev`, `pnpm start` and the Docker image start two processes: the Runtime
(`runtime/run.mjs`) and the web server.

| File | |
| --- | --- |
| `next.mjs` | `pnpm dev` and `pnpm start` |
| `standalone.mjs` | The Docker image's command |
| `start.mjs` | Starts both with a configured database |
| `supervisor.ts` | Starts both, and more, with the local database (the rest of this page) |
| `processes.mjs`, `lifetime.mjs` | What the two share: starting processes, and stopping them together |
| `web-front.mjs` | Loaded into the web server before Next: holds each request until `lib/server/web-front.ts` takes it |

Next serves the pages only. The web server passes `/api/*`, `/auth/callback` and
`/oauth/{plan}/callback` on to the Runtime, streams and uploads as they arrive. That
needs the preload, so start the web server with `pnpm dev`, `pnpm start` or
`launcher/standalone.mjs`, not with `next` or `server.js`. `next dev` reads
`host/proxy.ts` once: restart it after a change to that file.

With a configured database (`start.mjs`):

- The Runtime starts first and reports its address. The web server then gets that
  and a service key that is made up at every start and kept in memory. So a page is
  never served before the Runtime answers.
- When one of them ends by itself, the other is shut down and the launcher exits
  with 1. It restarts nothing: Docker, a process manager or the user does.
- SIGINT, SIGTERM or SIGHUP stops both at the same time and exits with 0. The
  launcher disconnects from its processes, which start their ordinary shutdown on
  that, also on Windows. Each limits its own shutdown
  (`lib/server/instrumentation-node.ts`); the launcher adds no limit.
- When the launcher itself is killed, both stop too. On macOS and Linux they still
  shut down in the ordinary way; Windows ends them at once.
- With `OPENMAIC_RUNTIME_URL` set, the web server runs alone, in the launcher's
  process.

# Local database contract

`pnpm dev`, `pnpm start` and `openmaic serve` use this path when no `DATABASE_URL`
is set and nothing marks a deployment: a container, an identity mode other than
single user, an `ACCESS_CODE` or a separate Runtime. A `DATABASE_URL` in the
environment never loads it.

The PostgreSQL programs come from the `@openmaic/pg16-<platform>-<arch>` package,
an optional dependency of the root `package.json` with an exact version. That list
is what makes a platform supported: to add one, publish its package and add it
there. Every start compares the installed files with the package's own checksums.
There is no download at run time. `OPENMAIC_PG_BIN` names another PostgreSQL 16 bin
directory for development.

The launcher derives a private home from the real checkout path and binds it
to the owner and cluster ID. See [postgres/README.md](postgres/README.md).
The supervisor harness runs separately with isolated settings.

Run the tests as an unprivileged user on macOS, glibc Linux or Windows with Node 24
and the workspace installed. Leave `PG_CONTRACT_URL` unset. The suites create
their own clusters.

```sh
OPENMAIC_TEST_PG_BIN=/absolute/path/to/bin pnpm exec vitest run --maxWorkers=2 \
  tests/launcher/instance.pg.test.ts tests/launcher/migration.pg.test.ts \
  tests/launcher/supervisor.pg.test.ts tests/launcher/selection.pg.test.ts \
  tests/launcher/checkpoints.pg.test.ts
```

The selection test exercises both adapters in a temporary checkout, including a
production build. The supervisor test forks `tests/launcher/supervise.ts`. A temporary Next
project inside the checkout serves the application's capabilities route, so
the test exercises an actual dev server and its separate worker without using
the checkout's data or build directory. It needs write access to the checkout.

`tests/launcher/first-start.mjs` runs `pnpm dev` with the bundled database.
`.github/workflows/local-database.yml` runs it on every supported platform.

## Startup and recovery

- Hold the instance lock through shutdown. Before reopening, check the previous
  process records and loopback listeners. A reused PID or port can block startup.
  Investigate the named process or listener before retrying. A PID on disk is
  never authority to send a signal.
- A short-lived process verifies the complete ledger before and after applying
  migrations in bootstrap order on one locked session. Missing trailing versions
  are upgrades. An internal gap, unexpected store, newer version or mismatched
  record blocks startup. Use compatible code or restore a cold backup into a new
  home. Inspect partial nontransactional changes before retrying.
- The standalone Runtime starts configured workers before listening. Its local
  token must authenticate on loopback. Next must then forward capabilities as
  the same owner using its service key. Only the ready callback announces a URL.
- Stop Next, which gives requests that are still open one second, drain the
  Runtime, check that every tracked process has exited, then stop PostgreSQL. On
  management pipe loss each child initiates its own shutdown. PostgreSQL can
  survive a manager crash. Recovery verifies its identity and checks for other
  clients before retiring it on the next start. A stalled process leaves evidence
  for inspection. Never delete a PID file.

## Coding projects

The launcher enables the agent runtime unless `OPENMAIC_AGENT_RUNTIME_ENABLED` is
set. Creating projects still needs a workbench build, an agent model with tool
calling, and a sandbox with a code template. The error names what is missing.
Learner code runs only in that sandbox, never on this machine.

- Checkpoint files are in `instance/checkpoints`, beside the cluster, so a cold
  backup keeps them consistent with their metadata. Setting
  `OPENMAIC_SANDBOX_CHECKPOINT_S3_BUCKET`, `ASSET_S3_BUCKET` or a host byte store
  sends new checkpoints there. If that backend fails, saving fails. Existing
  checkpoints stay readable where they were saved.
- `scripts/sandbox-preview-gateway.mjs` runs as another supervised child, on
  loopback only, with a new key at every start. It listens 201 above the web
  port (3201 beside 3000), or on `OPENMAIC_PREVIEW_LISTEN_PORT`. An occupied port
  stops startup. If the gateway exits, everything stops. To run your own gateway,
  set `OPENMAIC_SANDBOX_PREVIEW_ORIGIN` and `OPENMAIC_PREVIEW_GATEWAY_KEY`.
- Open the printed `127.0.0.1` address, or `localhost` with the same port: preview
  renewal accepts both. When `OPENMAIC_APP_ORIGIN` names another host, it accepts
  only that origin.

The preload relies on Node 24's server-listen diagnostics and the Next dev
worker's IPC channel. Recheck both dev and production startup when upgrading
Node or Next. Opening a browser remains outside this module.
