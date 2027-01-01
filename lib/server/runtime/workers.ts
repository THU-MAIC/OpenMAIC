interface Schedule {
  stop(): Promise<void>;
}

export interface BackgroundWorkers {
  legacyClassroomImport?: Schedule;
  assetSchedule?: Schedule;
  checkpointSchedule?: Schedule;
  learningLifecycle?: Schedule;
  guidedRecovery?: Schedule;
  teachingWatchdog?: Schedule;
  agentRunner?: import('@/lib/server/agent-runtime/runner').AgentRunnerHandle;
  extractionRunner?: Schedule;
  ownerExtractionRunner?: import('@/lib/server/material-extraction/owner-extraction').OwnerExtractionRunnerHandle;
  stopAgentEventNotifyBus?: () => Promise<void>;
  generationRunner?: Schedule;
  renderQueueRunner?: Schedule;
  courseImportRunner?: Schedule;
  courseExportRunner?: Schedule;
  materialCleanup?: Schedule;
}

/**
 * Publish handles as they start. A schema refusal can initiate shutdown while
 * the agent runner is still waiting for the extraction modules to load.
 */
export async function startBackgroundWorkers(
  workers: BackgroundWorkers,
  retireOnSchemaRefusal: (error: unknown) => Promise<void>,
  isStopping: () => boolean,
  required = false,
): Promise<void> {
  // The one-time import of classrooms earlier versions stored as files
  // (lib/server/legacy-classroom-import.ts). It reads the disk and the
  // database, so it runs in the background, retrying with backoff until it
  // completes: `register` must not wait on it.
  const { startLegacyClassroomImport } = await import('@/lib/server/legacy-classroom-import');
  workers.legacyClassroomImport = startLegacyClassroomImport();

  const { startAssetCollectorSchedule } =
    await import('@/lib/persistence/asset-collector-schedule');
  workers.assetSchedule = startAssetCollectorSchedule();
  const { startCheckpointCollector } = await import('@/lib/server/sandbox/checkpoint-collector');
  workers.checkpointSchedule = startCheckpointCollector();
  const { startLearningLifecycle } = await import('@/lib/server/pbl-v3/lifecycle-schedule');
  workers.learningLifecycle = startLearningLifecycle();
  const { startGuidedRecovery } = await import('@/lib/server/guided-study/worker');
  workers.guidedRecovery = startGuidedRecovery();
  const { startTeachingExecutionWatchdog } = await import('@/lib/server/pbl-v3/execution-watchdog');
  workers.teachingWatchdog = startTeachingExecutionWatchdog();

  try {
    // Course generation runs on the server in every deployment (classic
    // generation is the default product), so its worker does not depend on
    // the agent runtime being enabled. It only installs a timer; its tables
    // are provisioned by the first scan.
    const { startGenerationRunner } = await import('@/lib/server/generation/run/runner');
    workers.generationRunner = startGenerationRunner();
  } catch (error) {
    if (required) throw error;
    console.error('[instrumentation] Generation runner startup failed', error);
  }
  try {
    // The video export queue: this process sends queued exports to the render
    // service and follows them.
    const { isRenderServiceConfigured } = await import('@/lib/server/render-service');
    if (isRenderServiceConfigured()) {
      const { startRenderQueueRunner } = await import('@/lib/server/render-queue/runner');
      workers.renderQueueRunner = startRenderQueueRunner();
    }
  } catch (error) {
    if (required) throw error;
    console.error('[instrumentation] Render queue runner startup failed', error);
  }
  try {
    const { isServerPersistenceConfigured } = await import('@/lib/config/feature-flags');
    if (isServerPersistenceConfigured()) {
      const { startCourseImportRunner } = await import('@/lib/server/course-import/runner');
      const { startCourseExportRunner } = await import('@/lib/server/course-export/runner');
      if (!isStopping()) {
        workers.courseImportRunner = startCourseImportRunner();
        workers.courseExportRunner = startCourseExportRunner();
      }
    }
  } catch (error) {
    if (required) throw error;
    console.error('[instrumentation] Course import and export startup failed', error);
  }
  try {
    // Uploaded materials are extracted in the background from their upload
    // on (lib/server/material-extraction/owner-extraction.ts), wherever
    // uploads are served.
    const { isServerPersistenceConfigured } = await import('@/lib/config/feature-flags');
    if (isServerPersistenceConfigured()) {
      const { startMaterialCleanup } = await import('@/lib/server/materials/cleanup');
      workers.materialCleanup = startMaterialCleanup();
      const ownerExtraction = await import('@/lib/server/material-extraction/owner-extraction');
      if (!isStopping())
        workers.ownerExtractionRunner = ownerExtraction.startOwnerExtractionRunner();
    }
  } catch (error) {
    if (required) throw error;
    console.error('[instrumentation] Material extractor startup failed', error);
  }
  try {
    const { isAgentRuntimeConfigured } = await import('@/lib/config/feature-flags');
    if (isAgentRuntimeConfigured()) {
      // One dedicated LISTEN connection per application instance. The HTTP
      // SSE routes and the runner share its in-process fanout registry; it is
      // not a pool client and never scales with the number of streams.
      const { startAgentEventNotifyBus } =
        await import('@/lib/server/agent-runtime/event-notify-bus');
      const eventNotifyBus = startAgentEventNotifyBus();
      workers.stopAgentEventNotifyBus = () => eventNotifyBus.stop();
      // startAgentRunner only installs a timer. Store/schema initialization is
      // retained behind the store's lazy promise and never blocks register().
      const runtime = await import('@/lib/server/agent-runtime/runner');
      workers.agentRunner = runtime.startAgentRunner({
        onSchemaRefusal: retireOnSchemaRefusal,
      });
      const extraction = await import('@/lib/server/material-extraction/runner');
      // The session chain serves the copies made before conversations linked
      // the owner's own sources.
      if (!isStopping()) workers.extractionRunner = extraction.startMaterialExtractionRunner();
      if (!isStopping()) {
        // Two bounded passes over old material objects, one per start each;
        // neither blocks register() (see lib/server/materials/migrate-to-pool.ts).
        const materialPasses = import('@/lib/server/materials/migrate-to-pool');
        // Moving pre-pool material uploads into the asset pool is opt-in: it
        // deletes their old objects, so an operator turns it on only once every
        // instance runs this release.
        if (process.env.MATERIALS_POOL_BACKFILL === '1') {
          void materialPasses
            .then(({ migrateOwnerMaterialsToPool }) => migrateOwnerMaterialsToPool())
            .then((report) => console.info('[material-backfill] pass finished', report))
            .catch((error) => console.error('[material-backfill] pass failed', error));
        }
        // Old originals of deleted sources whose cleanup after deletion failed.
        // No new read reaches a deleted row, and this only retries a cleanup
        // the deletion already authorized, so it needs no flag.
        void materialPasses
          .then(({ removeDeletedOriginals }) => removeDeletedOriginals())
          .then((report) => console.info('[material-delete] cleanup pass finished', report))
          .catch((error) => console.error('[material-delete] cleanup pass failed', error));
      }
    }
  } catch (error) {
    if (required) throw error;
    console.error('[instrumentation] Agent runtime startup failed', error);
  }
}
