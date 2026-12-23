/**
 * Process-scoped boot, schema monitoring and shutdown for both Node roles.
 * Next waits for register(), so the schedules must not block on database I/O.
 */
import { startBackgroundWorkers, type BackgroundWorkers } from './runtime/workers';
import { closeClassroomHosts } from './native-chat/classroom-host';
import type { ExitHold } from '@/lib/server/exit-hold';

const SCHEMA_RETIREMENT_TIMEOUT_MS = 30_000;
/** How long a signal's shutdown may hold the process; a longer agent drain budget extends it. */
const SIGNAL_EXIT_TIMEOUT_MS = 30_000;
/** After a signal, how long Next.js may keep finishing open requests once the shutdown is done. */
const HTTP_CLOSE_GRACE_MS = 10_000;
/**
 * On a user's own computer an open page would hold the database that long too, and Windows
 * ends everything about five seconds after the window is closed.
 */
const LOCAL_HTTP_CLOSE_GRACE_MS = 1_000;

export async function registerNode(
  role: 'next' | 'standalone' = 'next',
  requireWorkers = false,
): Promise<void> {
  const { warnIfDefaultDatabasePasswordIsPublished } =
    await import('@/lib/server/database-password-warning');
  warnIfDefaultDatabasePasswordIsPublished();

  // A boot that fails here must stop the process. Next.js logs a throw from
  // `register` as "Failed to prepare server" but keeps listening and answers
  // every request with a 500, so the throw alone leaves a deployment that
  // looks alive and serves nothing. exitOnBootFailure prints the failure and
  // exits non-zero (see lib/server/boot-failure.ts): a refused configuration as
  // one line with the original message, anything else with its stack. The
  // rethrow is reached only where the exit is stubbed (tests).
  try {
    await validateBootConfiguration(role);
  } catch (error) {
    const { exitOnBootFailure } = await import('@/lib/server/boot-failure');
    await exitOnBootFailure(error);
    throw error;
  }

  // Warn-only checks on the configuration that passed validation: single-user
  // mode without ACCESS_CODE serves one library to whoever can reach the
  // server. Its warning names ACCESS_CODE itself, so the generic unset-code
  // warning is skipped then: one warning, not two.
  const { warnAboutOwnerIdentityConfiguration } = await import('@/lib/server/identity/registry');
  if (!warnAboutOwnerIdentityConfiguration()) {
    const { warnIfAccessCodeIsUnset } = await import('@/lib/server/access-code-warning');
    warnIfAccessCodeIsUnset(process.env.ACCESS_CODE);
  }

  // Warn-only: the workbench flag's previous name, still read until 1.6.0
  // (lib/server/workbench-flag-deprecation.ts).
  const { warnIfDeprecatedWorkbenchFlagIsUsed } =
    await import('@/lib/server/workbench-flag-deprecation');
  warnIfDeprecatedWorkbenchFlagIsUsed();
  const { warnAboutChatGPTPlanConfiguration } =
    await import('@/lib/server/chatgpt-plan/availability');
  warnAboutChatGPTPlanConfiguration();

  const { validateServerConfig } = await import('@/lib/server/config-validation');
  validateServerConfig();

  // Files a killed server was parsing, deleted in the background.
  const { removeLeftoverParseDirectories } = await import('@/lib/document/local-parser/run');
  void removeLeftoverParseDirectories();

  // Every store's recorded schema versions, read in the background: a database
  // this release must not run against (upgraded by a newer release) stops the
  // process here rather than failing every request that touches the store
  // (lib/persistence/schema-boot-check.ts).
  const { startSchemaBootCheck, startRuntimeSchemaMonitor } =
    await import('@/lib/persistence/schema-boot-check');
  void startSchemaBootCheck(process.env.DATABASE_URL ?? '');

  // Warn-only: the instance secret that seals keys saved in the model settings
  // (lib/server/instance-secret-check.ts), checked against the keys already
  // stored with one query in the background. It never stops the server.
  const { warnAboutInstanceSecret } = await import('@/lib/server/instance-secret-check');
  void warnAboutInstanceSecret();

  const workers: BackgroundWorkers = {};
  let schemaMonitor: ReturnType<typeof startRuntimeSchemaMonitor> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  // Holds Next's exit on SIGTERM/SIGINT until the shutdown below has settled.
  let exitHold: ExitHold | undefined;
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      // Stop every worker from claiming immediately, then await all parks before
      // closing their shared pool. A busy extractor must not delay other stops.
      const draining = [
        ['Material extraction runner', workers.extractionRunner],
        ['Material clean-up', workers.materialCleanup],
        ['Agent runner', workers.agentRunner],
        ['Generation runner', workers.generationRunner],
        ['Render queue runner', workers.renderQueueRunner],
        ['Learning lifecycle', workers.learningLifecycle],
      ] as const;
      await Promise.all([
        closeClassroomHosts(),
        ...draining.map(async ([name, worker]) => {
          try {
            await worker?.stop();
          } catch (error) {
            console.error(`[instrumentation] ${name} drain failed`, error);
          }
        }),
        (async () => {
          try {
            // Bounded: a provider call cannot be cancelled. A run still going
            // when the pool closes cannot commit anything (every write of it
            // checks its claim in a transaction of its own); its lease expires
            // and another instance claims the source again.
            const drained = await workers.ownerExtractionRunner?.stop();
            if (drained && !drained.drained) {
              console.warn(
                `[instrumentation] Owner extraction not drained: ${drained.running} run(s) still going`,
              );
            }
          } catch (error) {
            console.error('[instrumentation] Owner extraction runner drain failed', error);
          }
        })(),
      ]);
      // Watched until the workers have drained: a schema refusal while agent
      // sessions finish their turn still hands them off at once.
      schemaMonitor?.stop();
      try {
        // Started at boot with the agent runtime, or on demand by the first
        // stream that subscribes to it (a generation run's events).
        await (
          workers.stopAgentEventNotifyBus ??
          (await import('@/lib/server/agent-runtime/event-notify-bus')).stopAgentEventNotifyBus
        )();
      } catch (error) {
        console.error('[instrumentation] Agent event notify bus drain failed', error);
      }
      try {
        await workers.legacyClassroomImport?.stop();
      } catch (error) {
        console.error('[instrumentation] Legacy classroom import drain failed', error);
      }
      try {
        await workers.assetSchedule?.stop();
      } catch (error) {
        console.error('[instrumentation] Asset collector drain failed', error);
      }
      await workers.checkpointSchedule?.stop();
      await workers.teachingWatchdog?.stop();
      const connectionString = process.env.DATABASE_URL?.trim();
      if (connectionString) {
        try {
          const { getServerPersistenceProvider } =
            await import('@/lib/persistence/server-provider');
          const { pool } = await getServerPersistenceProvider(connectionString);
          await pool.end();
        } catch (error) {
          console.error('[instrumentation] Persistence pool shutdown failed', error);
        }
      }
    })();
    return shutdownPromise;
  };
  let schemaRetirement: Promise<void> | undefined;
  const retireOnSchemaRefusal = (error: unknown): Promise<void> => {
    schemaRetirement ??= (async () => {
      // No session may keep running against the refused schema: hand them all
      // off now, so the shutdown below has nothing to drain.
      try {
        workers.agentRunner?.handOff();
      } catch (failure) {
        console.error('[instrumentation] Agent runner handoff failed', failure);
      }
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        deadline = setTimeout(() => {
          console.error(
            `[instrumentation] Schema retirement timed out after ${SCHEMA_RETIREMENT_TIMEOUT_MS}ms; exiting with work still settling`,
          );
          resolve();
        }, SCHEMA_RETIREMENT_TIMEOUT_MS);
      });
      try {
        // Preserve normal parks and late-lease cleanup, but an incompatible
        // process must still exit if a lock keeps pool.end() pending forever.
        await Promise.race([shutdown(), timedOut]);
      } catch (failure) {
        console.error('[instrumentation] Schema retirement drain failed', failure);
      } finally {
        clearTimeout(deadline);
      }
      // This retirement exits on its own from here, with its own code: release a
      // signal's hold right before, and keep a later signal from installing one
      // that would defer this exit.
      try {
        const { exitOnRuntimeSchemaRefusal } = await import('@/lib/server/boot-failure');
        exitHold ??= { release: () => {} };
        exitHold.release();
        await exitOnRuntimeSchemaRefusal(error);
      } catch (failure) {
        console.error('[instrumentation] Schema retirement exit failed', failure);
        exitHold ??= { release: () => {} };
        exitHold.release();
        process.exit(1);
      }
    })();
    return schemaRetirement;
  };

  if (role === 'standalone' || process.env.OPENMAIC_RUNTIME_MODE?.trim() !== 'external') {
    await startBackgroundWorkers(
      workers,
      retireOnSchemaRefusal,
      () => !!shutdownPromise,
      requireWorkers,
    );
  }

  // Next.js handles SIGTERM/SIGINT itself: it stops accepting connections,
  // finishes open requests and exits, without waiting for the shutdown above,
  // which would cut running agent sessions off instead of draining them. Its
  // exit is therefore held until that shutdown has settled; a schema-refusal
  // retirement under way exits with its own code instead.
  const { holdProcessExit } = await import('@/lib/server/exit-hold');
  const { agentRuntimeConfig } = await import('@/lib/server/agent-runtime/config');
  const { isManagedLocally } = await import('@/lib/server/runtime/data-root');
  const httpGraceMs = isManagedLocally() ? LOCAL_HTTP_CLOSE_GRACE_MS : HTTP_CLOSE_GRACE_MS;
  const onSignal = (signalCode: number) => () => {
    exitHold ??= holdProcessExit({
      shutdown: shutdown().catch((error) =>
        console.error('[instrumentation] Shutdown failed', error),
      ),
      signalCode,
      httpGraceMs: role === 'next' ? httpGraceMs : 0,
      deadlineMs: Math.max(SIGNAL_EXIT_TIMEOUT_MS, agentRuntimeConfig.stopTimeoutMs + 5_000),
      exitOwnedElsewhere: () => schemaRetirement !== undefined,
    });
  };
  process.once('SIGTERM', onSignal(143));
  process.once('SIGINT', onSignal(130));
  // The terminal was closed. Next.js does not listen for that, so pass it on as
  // SIGTERM. It can arrive twice, from the system and from the shell: the second
  // one must not end the process before its shutdown has.
  process.once('SIGHUP', () => process.emit('SIGTERM', 'SIGTERM'));
  process.on('SIGHUP', () => {});
  // What is logged from then on has nowhere to go, which must not end it either.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EIO') throw error;
    });
  }
  // Generation and persistence remain active when the Agent feature is off.
  // Start after all handles exist, and never revive monitoring during retirement.
  if (!shutdownPromise) schemaMonitor = startRuntimeSchemaMonitor(retireOnSchemaRefusal);
}

/**
 * The fatal boot validations: each throws on a configuration the server must
 * not start with, and the throw stops the process (see `register`). Warnings (the unset ACCESS_CODE warning, the model-routing
 * checks) are not here and never stop the process.
 */
async function validateBootConfiguration(role: 'next' | 'standalone'): Promise<void> {
  // Each check runs through runConfigurationCheck, so only what the check
  // itself throws is reported as a refused configuration; a module that fails
  // to load is reported as a startup failure, with its stack.
  const { runConfigurationCheck } = await import('@/lib/server/boot-configuration-error');

  // The database, before anything else: every course, chat and asset lives in
  // it and there is no browser-storage fallback, so a server without one would
  // boot, pass its health check and then fail every persistence request. The
  // refusal names the fix (`pnpm db:up` locally, DATABASE_URL or
  // `docker compose up` for a deployment).
  const { requireDatabaseUrl } = await import('@/lib/server/database-requirement');
  runConfigurationCheck(() => requireDatabaseUrl());
  runConfigurationCheck(() => {
    const mode = process.env.OPENMAIC_RUNTIME_MODE?.trim();
    if (mode && mode !== 'embedded' && mode !== 'external') {
      throw new Error('OPENMAIC_RUNTIME_MODE must be embedded or external');
    }
  });
  if (role === 'next') {
    const { isRuntimeExternal, readExternalEndpoint } =
      await import('@/lib/server/runtime-forward/endpoint');
    runConfigurationCheck(() => {
      if (isRuntimeExternal()) readExternalEndpoint();
    });
  }
  const { pblIdleTimeoutMs, pblArchiveFailureGraceMs } =
    await import('@/lib/server/pbl-v3/lifecycle-config');
  runConfigurationCheck(() => pblIdleTimeoutMs());
  runConfigurationCheck(() => pblArchiveFailureGraceMs());

  // Runner startup is best-effort. Refuse invalid deadlines before starting any workers.
  const { generationStepDeadlines } = await import('@/lib/server/generation/run/deadline');
  runConfigurationCheck(generationStepDeadlines);

  // The deployment's model configuration: openmaic.yml (or the file named by
  // OPENMAIC_CONFIG), or workspace settings. A
  // malformed file, an unset `${VAR}` or a slot pointing at an undeclared
  // provider is refused here with every problem listed. Deprecated provider
  // settings are reported once without preventing startup.
  const { deploymentConfig } = await import('@/lib/server/model-config/runtime');
  runConfigurationCheck(deploymentConfig);

  // The asset quota, read here rather than at the first persistence request.
  // The provider that consumes it is lazy and memoised, so a malformed ceiling
  // would otherwise let the process boot, pass its health check, and then fail
  // every persistence request -- documents and runtime included -- until it was
  // fixed and the process restarted. `register` runs before the server is
  // ready, so throwing here is what makes a misconfigured deployment fail to
  // start instead of failing to work. First, so the throw cannot skip the
  // teardown registration for something `register` has already started.
  const { resolveAssetQuotaBytes } = await import('@/lib/persistence/asset-quota');
  runConfigurationCheck(resolveAssetQuotaBytes);

  // The pending-allocation window, for the same reason and at the same moment.
  // Too short is worse than malformed: it silently expires allocations whose
  // document write was still coming, so it must fail the process rather than
  // the request that discovers it.
  const { resolveAssetPendingTtlMs } = await import('@/lib/persistence/asset-pending-ttl');
  runConfigurationCheck(resolveAssetPendingTtlMs);

  // Owner identity, for the same reason and at the same moment. A malformed
  // PERSISTENCE_SHARED_OWNER_ID or single-user setting, the two together, or a
  // setting a host registration would ignore,
  // would otherwise boot, pass its health check, and then fail (or silently
  // mis-identify) every owner-scoped request — and an operator has no way to
  // tell from the outside that their setting was not accepted. An empty value
  // is treated as unset, so this only rejects values that are present and
  // unusable.
  //
  // A host that brings its own identity registers its owner auth methods
  // here, in the order they are asked, before validation and before the
  // server serves a request, and with them any host extension hooks (course
  // creation, library listing, upload admission, the asset byte store, and
  // the admission, execution context and notifications of generation runs):
  //
  //   const { configureOwnerAuthentication } = await import('@/lib/server/identity');
  //   configureOwnerAuthentication({ methods: [myOwnerAuthMethod] });
  //   const { configurePersistenceHooks, configureAssetByteStore } =
  //     await import('@/lib/server/persistence-hooks');
  //   configurePersistenceHooks(myPersistenceHooks);
  //   configureAssetByteStore(myAssetByteStore);
  //   const { configureGenerationRunHooks } = await import('@/lib/server/generation-run-hooks');
  //   configureGenerationRunHooks(myGenerationRunHooks);
  //
  // A registration that throws stops the process too, reported as a startup
  // failure with its stack (it is host code, not a setting).
  const { validateOwnerIdentityConfiguration } = await import('@/lib/server/identity/registry');
  runConfigurationCheck(validateOwnerIdentityConfiguration);

  // The registered hooks, for the same reason and at the same moment: a host
  // byte store that cannot sign under ASSET_BYTE_EGRESS=redirect would
  // otherwise be discovered by the first asset read.
  const { validatePersistenceHooksConfiguration } =
    await import('@/lib/server/persistence-hooks/registry');
  runConfigurationCheck(validatePersistenceHooksConfiguration);
}
