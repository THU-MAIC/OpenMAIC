# Launcher

`pnpm start` runs one process, the Runtime, which serves the built website as well
(`runtime/web-app.ts`). `pnpm dev` runs two: the Runtime, and Vite's development
server in front of it. The Docker image needs no launcher: it runs `runtime/run.mjs`.

| File | |
| --- | --- |
| `app.mjs` | `pnpm dev` and `pnpm start` |
| `settings.mjs` | Reads the `.env` files, for the build and both commands |
| `start.mjs` | `pnpm dev` with a configured database |
| `development.ts` | What Vite's development server asks the Runtime for, and which files it never serves |
| `supervisor.ts` | Both commands with the local database (the rest of this page) |
| `processes.mjs`, `lifetime.mjs` | What the two share: starting processes, and stopping them together |

In development Vite serves the sources and passes `/api/*`, `/auth/callback` and
`/oauth/{plan}/callback` on to the Runtime, streams and uploads as they arrive
(`vite.config.ts`). It asks the Runtime for every page too, so a host's `proxy.ts`
and `renderHtmlHead()` work as in production, and adds its own scripts to the answer.
It never serves `openmaic.yml`, `.env` files, `data/` or `logs/`; the rest of the
checkout can be read by whoever reaches the port. Hot reloads do not reach the Runtime: restart `pnpm dev` after a
change to what it runs, `host/server.ts` and `host/proxy.ts` included.

`pnpm start` listens on every address, on `PORT` or 3000. There it writes no
connection file, so the `openmaic` command does not find it: use `-H 127.0.0.1`
where only this computer needs it.

`pnpm dev` with a configured database (`start.mjs`):

- The Runtime starts first, on the port after the website's, or on
  `OPENMAIC_RUNTIME_PORT`, and reports its address. Vite then gets that. So a page is
  never served before the Runtime answers.
- When one of them ends by itself, the other is shut down and the launcher exits
  with 1. It restarts nothing.
- SIGINT, SIGTERM or SIGHUP stops both at the same time and exits with 0. The
  launcher disconnects from its processes, which start their ordinary shutdown on
  that, also on Windows. Each limits its own shutdown
  (`lib/server/instrumentation-node.ts`); the launcher adds no limit.
- When the launcher itself is killed, both stop too. On macOS and Linux they still
  shut down in the ordinary way; Windows ends them at once.

# Local database contract

`pnpm dev`, `pnpm start` and `openmaic serve` use this path when no `DATABASE_URL`
is set and nothing marks a deployment: a container, an identity mode other than
single user, an `ACCESS_CODE` or a setting of a separate Runtime
(`OPENMAIC_RUNTIME_HOST`, `_PORT`, `_PUBLIC`, `_ROLE` or `_SERVICE_KEY`). A `DATABASE_URL` in the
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

The selection test exercises both adapters in a temporary checkout, with a page in
place of a production build. The supervisor test forks `tests/launcher/supervise.ts`. A
temporary site inside the checkout is served by an actual Vite server in front of the
actual Runtime, without using the checkout's data or build directory. It needs write
access to the checkout.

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
  token must authenticate on loopback, and the website's address must then answer
  capabilities as the same owner. Only the ready callback announces a URL.
- Stop the preview gateway and Vite, drain the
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

The preload (`lifetime.mjs`) relies on Node 24's server-listen diagnostics. Recheck both
commands when upgrading Node or Vite. Opening a browser remains outside this module.
