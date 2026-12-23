# Managed launcher contract

The development and serve adapters use this path only with an explicit
PostgreSQL 16 bin directory. There is no package lookup or automatic download.
The launcher derives a private home from the real checkout path and binds it
to the owner and cluster ID. See [postgres/README.md](postgres/README.md).
The supervisor harness runs separately with isolated settings.

Run the tests as an unprivileged user on macOS or glibc Linux with Node 24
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
- Stop Next, drain the Runtime, check that every tracked process has exited,
  then stop PostgreSQL. On management pipe loss each child initiates its own
  shutdown. PostgreSQL can survive a manager crash. Recovery verifies its
  identity and checks for other clients before retiring it on the next start.
  A stalled process leaves evidence for inspection. Never delete a PID file.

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
Node or Next. Platform package resolution and browser opening remain outside
this module.
