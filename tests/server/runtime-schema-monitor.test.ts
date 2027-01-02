import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  monitorStart: vi.fn(),
  monitorStop: vi.fn(),
  agentStop: vi.fn(async () => {}),
  agentHandOff: vi.fn(),
  materialStop: vi.fn(async () => {}),
  lifecycleStop: vi.fn(async () => {}),
  checkpointStop: vi.fn(async () => {}),
  refuse: undefined as unknown as (error: unknown) => Promise<void>,
  agentRefuse: undefined as unknown as (error: unknown) => Promise<void>,
  generationStart: vi.fn(),
  generationStop: vi.fn(async () => {}),
  courseImportStop: vi.fn(async () => {}),
  courseExportStop: vi.fn(async () => {}),
  agentStart: vi.fn(),
  classroomStop: vi.fn(async () => {}),
  poolEnd: vi.fn(async () => {}),
  exit: vi.fn(async () => {}),
  terminate: undefined as (() => void) | undefined,
  interrupt: undefined as (() => void) | undefined,
}));
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: runtime.monitorStart,
}));
vi.mock('@/lib/server/native-chat/classroom-host', () => ({
  closeClassroomHosts: runtime.classroomStop,
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: { end: runtime.poolEnd } }),
}));
vi.mock('@/lib/server/generation/run/runner', () => ({
  startGenerationRunner: runtime.generationStart,
}));
// Real workers would scan the stub database, and report that in whichever test runs by then.
vi.mock('@/lib/server/course-import/runner', () => ({
  startCourseImportRunner: () => ({ stop: runtime.courseImportStop }),
}));
vi.mock('@/lib/server/course-export/runner', () => ({
  startCourseExportRunner: () => ({ stop: runtime.courseExportStop }),
}));
vi.mock('@/lib/server/materials/migrate-to-pool', () => ({
  removeDeletedOriginals: async () => ({}),
}));
vi.mock('@/lib/server/agent-runtime/runner', () => ({ startAgentRunner: runtime.agentStart }));
vi.mock('@/lib/server/legacy-classroom-import', () => ({
  startLegacyClassroomImport: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/materials/cleanup', () => ({
  startMaterialCleanup: () => ({ stop: runtime.materialStop }),
}));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({
  startAssetCollectorSchedule: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/sandbox/checkpoint-collector', () => ({
  startCheckpointCollector: () => ({ stop: runtime.checkpointStop }),
}));
vi.mock('@/lib/server/guided-study/worker', () => ({ startGuidedRecovery: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/lifecycle-schedule', () => ({
  startLearningLifecycle: () => ({ stop: runtime.lifecycleStop }),
}));
vi.mock('@/lib/server/pbl-v3/execution-watchdog', () => ({
  startTeachingExecutionWatchdog: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/server/model-config/runtime', () => ({ deploymentConfig: vi.fn() }));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/server/material-extraction/owner-extraction', () => ({
  startOwnerExtractionRunner: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/material-extraction/runner', () => ({
  startMaterialExtractionRunner: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  startAgentEventNotifyBus: () => ({ stop: async () => {} }),
  stopAgentEventNotifyBus: async () => {},
}));
vi.mock('@/lib/server/boot-failure', () => ({ exitOnRuntimeSchemaRefusal: runtime.exit }));

import { registerNode } from '@/lib/server/instrumentation-node';
import { closeBeforeDatabase } from '@/lib/server/request-drain';

let shutdownComplete: ReturnType<typeof Promise.withResolvers<void>>;
let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  shutdownComplete = Promise.withResolvers<void>();
  runtime.poolEnd.mockImplementation(async () => {
    shutdownComplete.resolve();
  });
  runtime.generationStop.mockReset().mockResolvedValue(undefined);
  runtime.materialStop.mockReset().mockResolvedValue(undefined);
  runtime.checkpointStop.mockReset().mockResolvedValue(undefined);
  runtime.generationStart.mockReturnValue({ stop: runtime.generationStop });
  runtime.monitorStart.mockImplementation((refuse: typeof runtime.refuse) => {
    runtime.refuse = refuse;
    return { stop: runtime.monitorStop };
  });
  runtime.agentStart.mockImplementation((options: { onSchemaRefusal: typeof runtime.refuse }) => {
    runtime.agentRefuse = options.onSchemaRefusal;
    return { stop: runtime.agentStop, handOff: runtime.agentHandOff };
  });
  runtime.terminate = undefined;
  runtime.interrupt = undefined;
  vi.stubEnv('DATABASE_URL', 'postgres://runtime-monitor-test/openmaic');
  vi.stubEnv('ACCESS_CODE', 'long-random-code-for-test');
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'false');
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(process.stdout, 'on').mockReturnValue(process.stdout);
  vi.spyOn(process.stderr, 'on').mockReturnValue(process.stderr);
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event === 'SIGTERM') runtime.terminate = listener;
    if (event === 'SIGINT') runtime.interrupt = listener;
    return process;
  });
  // A signal holds the process exit until the shutdown is done.
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
/** Signal the registration as another listener of the same signal would: its handler runs, then it asks to exit. */
async function signalAndExit(handler: () => void, code: number): Promise<void> {
  handler();
  process.exit(code);
  await shutdownComplete.promise;
  // The hold is over once process.exit is the stub again.
  await vi.waitFor(() => expect(process.exit).toBe(exit));
}
afterEach(async () => {
  if (runtime.terminate) await signalAndExit(runtime.terminate, 143);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([undefined, 'false'])(
  'monitors and retires generation and persistence with the agent flag %s',
  async (flag) => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', flag);
    await registerNode('standalone');
    expect(runtime.generationStart).toHaveBeenCalledOnce();
    expect(runtime.agentStart).not.toHaveBeenCalled();
    expect(runtime.monitorStart).toHaveBeenCalledOnce();
    const error = Object.assign(new Error('database upgraded by a peer'), {
      name: 'SchemaVersionAheadError',
    });
    await runtime.refuse(error);
    expect(runtime.monitorStop).toHaveBeenCalledOnce();
    expect(runtime.generationStop).toHaveBeenCalledOnce();
    expect(runtime.courseImportStop).toHaveBeenCalledOnce();
    expect(runtime.courseExportStop).toHaveBeenCalledOnce();
    expect(runtime.poolEnd).toHaveBeenCalledOnce();
    expect(runtime.exit).toHaveBeenCalledWith(error);
    expect(runtime.generationStop.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.poolEnd.mock.invocationCallOrder[0],
    );
    expect(runtime.poolEnd.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.exit.mock.invocationCallOrder[0],
    );
  },
);

it('shares one drain and exit when the process monitor and Agent both refuse the schema', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.generationStop.mockImplementationOnce(() => {
    draining.resolve();
    return release.promise;
  });
  try {
    await registerNode('standalone');
    expect(runtime.agentStart).toHaveBeenCalledOnce();
    expect(runtime.monitorStart).toHaveBeenCalledOnce();
    const error = Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' });
    const processRetirement = runtime.refuse(error);
    const agentRetirement = runtime.agentRefuse(error);
    await draining.promise;
    expect(runtime.exit).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([processRetirement, agentRetirement]);
    expect(runtime.generationStop).toHaveBeenCalledOnce();
    expect(runtime.agentStop).toHaveBeenCalledOnce();
    expect(runtime.poolEnd).toHaveBeenCalledOnce();
    expect(runtime.exit).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
  }
});

it('stops monitoring before persistence closes on ordinary shutdown', async () => {
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  await signalAndExit(terminate, 143);
  expect(runtime.monitorStop).toHaveBeenCalledOnce();
  expect(runtime.monitorStop.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.poolEnd.mock.invocationCallOrder[0],
  );
  expect(runtime.exit).not.toHaveBeenCalled();
});

it('keeps monitoring while the runner drains, so a schema refusal then hands sessions off', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.agentStop.mockImplementationOnce(() => {
    draining.resolve();
    return release.promise;
  });
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  try {
    terminate();
    process.exit(143);
    await draining.promise;
    expect(runtime.monitorStop).not.toHaveBeenCalled();
    // The new release migrates the database while sessions finish their turn.
    const error = Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' });
    const retirement = runtime.refuse(error);
    expect(runtime.agentHandOff).toHaveBeenCalledOnce();
    release.resolve();
    await retirement;
    expect(runtime.exit).toHaveBeenCalledWith(error);
    expect(process.exit).toBe(exit);
    expect(exit).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

it('still exits with code 1 when the retirement cannot report the schema refusal', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const failure = new Error('stderr is gone');
  runtime.exit.mockRejectedValueOnce(failure);
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  // A signal's hold defers the exit another listener asks for.
  terminate();
  process.exit(143);
  await runtime.refuse(
    Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' }),
  );
  expect(console.error).toHaveBeenCalledWith(
    '[instrumentation] Schema retirement exit failed',
    failure,
  );
  expect(exit).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(1);
  expect(process.exit).toBe(exit);
});

it('hands running sessions off before draining when the process monitor refuses the schema', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  await registerNode('standalone');
  const error = Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' });
  await runtime.refuse(error);
  expect(runtime.agentHandOff).toHaveBeenCalledOnce();
  expect(runtime.agentHandOff.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.agentStop.mock.invocationCallOrder[0],
  );
  expect(runtime.exit).toHaveBeenCalledWith(error);
});

it.each([
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const)(
  'holds the exit asked for on %s until the shutdown has drained the runner (code %i)',
  async (signal, code) => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    const draining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    runtime.agentStop.mockImplementationOnce(() => {
      draining.resolve();
      return release.promise;
    });
    await registerNode('standalone');
    const handler = signal === 'SIGTERM' ? runtime.terminate : runtime.interrupt;
    // This registration exits here: afterEach must not signal it again.
    runtime.terminate = undefined;
    runtime.interrupt = undefined;
    try {
      handler!();
      // Another listener asks to exit while the runner drains.
      process.exit(code);
      await draining.promise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(exit).not.toHaveBeenCalled();
      release.resolve();
      await shutdownComplete.promise;
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(code));
      expect(exit).toHaveBeenCalledOnce();
      expect(runtime.poolEnd.mock.invocationCallOrder[0]).toBeLessThan(
        exit.mock.invocationCallOrder[0],
      );
    } finally {
      release.resolve();
    }
  },
);

it('leaves the exit to a schema-refusal retirement under way when a signal arrives', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.agentStop.mockImplementationOnce(() => {
    draining.resolve();
    return release.promise;
  });
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  const error = Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' });
  try {
    const retirement = runtime.refuse(error);
    await draining.promise;
    terminate();
    process.exit(143);
    release.resolve();
    await retirement;
    // The retirement reports the refusal and exits with its own code.
    expect(runtime.exit).toHaveBeenCalledWith(error);
    await vi.waitFor(() => expect(process.exit).toBe(exit));
    expect(exit).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

it('waits for classroom hosts before closing the shared pool on SIGTERM', async () => {
  const release = Promise.withResolvers<void>();
  runtime.classroomStop.mockReturnValueOnce(release.promise);
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  const closing = signalAndExit(terminate, 143);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.classroomStop).toHaveBeenCalledOnce();
    expect(runtime.poolEnd).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await closing;
  }
  expect(runtime.poolEnd).toHaveBeenCalledOnce();
});

it('stops generation and sandbox maintenance from claiming while a busy material worker drains', async () => {
  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.materialStop.mockImplementationOnce(() => {
    draining.resolve();
    return release.promise;
  });
  try {
    await registerNode('standalone');
    const retirement = runtime.refuse(
      Object.assign(new Error('schema refusal'), { name: 'SchemaVersionAheadError' }),
    );
    await draining.promise;
    expect(runtime.generationStop).toHaveBeenCalledOnce();
    expect(runtime.lifecycleStop).toHaveBeenCalledOnce();
    expect(runtime.poolEnd).not.toHaveBeenCalled();
    release.resolve();
    await retirement;
    expect(runtime.poolEnd).toHaveBeenCalledOnce();
    expect(runtime.exit).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
  }
});

it.each(['SchemaVersionAheadError', 'SchemaMigrationChecksumError'])(
  'exits within the retirement deadline when pool shutdown never settles (%s)',
  async (name) => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    runtime.poolEnd.mockImplementationOnce(async () => {
      closing.resolve();
      await release.promise;
      shutdownComplete.resolve();
    });
    await registerNode('standalone');
    vi.useFakeTimers();
    const error = Object.assign(new Error('database incompatible'), { name });
    const retirement = runtime.refuse(error);
    try {
      await closing.promise;
      expect(runtime.agentStop).toHaveBeenCalledOnce();
      expect(runtime.generationStop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      // Another refusal shares the original deadline rather than extending it.
      const concurrent = runtime.agentRefuse(error);
      expect(concurrent).toBe(retirement);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(runtime.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.exit).toHaveBeenCalledOnce();
      expect(runtime.exit).toHaveBeenCalledWith(error);
      await retirement;
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('retirement timed out'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      // Simulate the lock releasing only AFTER the exit assertion. The deadline
      // must not rely on an explicit unlock/cancel to make pool.end() resolve.
      release.resolve();
      await retirement;
      await shutdownComplete.promise;
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runtime.exit).toHaveBeenCalledOnce();
  },
);

it("still exits for a schema refusal whose deadline passes while a signal's hold waits", async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.poolEnd.mockImplementationOnce(async () => {
    closing.resolve();
    await release.promise;
    shutdownComplete.resolve();
  });
  // As the real one does: report, then exit with the refusal's own code.
  runtime.exit.mockImplementationOnce(async () => {
    process.exit(1);
  });
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  vi.useFakeTimers();
  const error = Object.assign(new Error('database incompatible'), {
    name: 'SchemaVersionAheadError',
  });
  const retirement = runtime.refuse(error);
  try {
    await closing.promise;
    // A SIGTERM arrives while the pool cannot close; another listener asks to exit.
    terminate();
    process.exit(143);
    await vi.advanceTimersByTimeAsync(30_000);
    await retirement;
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    release.resolve();
    await retirement;
    await shutdownComplete.promise;
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(exit).toHaveBeenCalledOnce();
});

it("leaves the exit to a schema refusal that follows a signal's hold when the shutdown hangs", async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.poolEnd.mockImplementationOnce(async () => {
    closing.resolve();
    await release.promise;
    shutdownComplete.resolve();
  });
  runtime.exit.mockImplementationOnce(async () => {
    process.exit(1);
  });
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  vi.useFakeTimers();
  const error = Object.assign(new Error('database incompatible'), {
    name: 'SchemaVersionAheadError',
  });
  let retirement: Promise<void> | undefined;
  try {
    // The signal comes first; its hold's deadline passes before the
    // retirement's, while the pool cannot close.
    terminate();
    process.exit(143);
    await closing.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    retirement = runtime.refuse(error);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await retirement;
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    release.resolve();
    await retirement;
    await shutdownComplete.promise;
  }
});

it('lets a schema refusal exit even when a signal arrives while it is exiting', async () => {
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  await registerNode('standalone');
  const terminate = runtime.terminate!;
  runtime.terminate = undefined;
  // The signal lands while the refusal is being reported, before its exit.
  runtime.exit.mockImplementationOnce(async () => {
    terminate();
    process.exit(1);
  });
  await runtime.refuse(
    Object.assign(new Error('newer database'), { name: 'SchemaVersionAheadError' }),
  );
  expect(exit).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(1);
  expect(process.exit).toBe(exit);
});

it('clears the retirement deadline when the normal drain completes', async () => {
  await registerNode('standalone');
  vi.useFakeTimers();
  await runtime.refuse(
    Object.assign(new Error('schema refusal'), { name: 'SchemaVersionAheadError' }),
  );
  expect(runtime.exit).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(runtime.exit).toHaveBeenCalledOnce();
  expect(console.error).not.toHaveBeenCalled();
});

it('still exits for the original schema refusal if a cleanup step fails', async () => {
  const failure = new Error('checkpoint cleanup failed');
  runtime.checkpointStop.mockRejectedValueOnce(failure);
  await registerNode('standalone');
  vi.useFakeTimers();
  const error = Object.assign(new Error('schema refusal'), { name: 'SchemaVersionAheadError' });
  try {
    await runtime.refuse(error);
    expect(runtime.exit).toHaveBeenCalledWith(error);
    expect(console.error).toHaveBeenCalledWith(
      '[instrumentation] Schema retirement drain failed',
      failure,
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    // This deliberate failure exits before reaching the mocked pool close.
    shutdownComplete.resolve();
  }
});

it.each(['a signal', 'a schema refusal'])(
  'closes the database only after the open requests, on %s',
  async (reason) => {
    const requests = Promise.withResolvers<void>();
    const closeListener = vi.fn(() => requests.promise);
    closeBeforeDatabase(closeListener);
    await registerNode('standalone');
    if (reason === 'a signal') runtime.terminate!();
    else void runtime.refuse(new Error('database upgraded by a peer'));
    await vi.waitFor(() => expect(runtime.generationStop).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closeListener).toHaveBeenCalledOnce();
    expect(runtime.poolEnd).not.toHaveBeenCalled();
    requests.resolve();
    await vi.waitFor(() => expect(runtime.poolEnd).toHaveBeenCalledOnce());
  },
);

it('waits for work queued by a stopping worker before closing the pool', async () => {
  const write = Promise.withResolvers<void>();
  let pending: Promise<void> | undefined;
  const drain = vi.fn(async () => pending);
  closeBeforeDatabase(drain);
  runtime.generationStop.mockImplementationOnce(async () => {
    pending = write.promise;
  });
  await registerNode('standalone');
  try {
    runtime.terminate!();
    await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(2));
    expect(runtime.poolEnd).not.toHaveBeenCalled();
  } finally {
    write.resolve();
  }
  await shutdownComplete.promise;
  expect(runtime.poolEnd).toHaveBeenCalledOnce();
});
