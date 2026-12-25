/**
 * `startRuntime()`: the kernel's one entry point. It starts the background
 * workers (`lib/server/instrumentation-node.ts`), then the HTTP listener, and
 * writes the connection file.
 *
 * A host passes its own extension points here; anything it leaves out uses
 * the open-source default (`./extensions.ts`).
 */
import { CONTRACT_VERSION } from '@/runtime/contract';
import {
  defaultAdmission,
  defaultEvents,
  defaultModels,
  type RuntimeAdmission,
  type RuntimeEvents,
  type RuntimeIdentity,
  type RuntimeModels,
} from '@/runtime/extensions';
import { getCapabilities } from '@/runtime/handlers/capabilities';
import {
  createCourse,
  deleteCourse,
  getCourseScenes,
  getCourseSnapshot,
  listCourses,
  moveCourse,
  renameCourse,
} from '@/runtime/handlers/courses';
import { createFolder, deleteFolder, listFolders, renameFolder } from '@/runtime/handlers/folders';
import {
  cancelGeneration,
  confirmGenerationOutline,
  getGenerationSnapshot,
  holdGenerationOutline,
  listGenerations,
  retryGeneration,
  startGeneration,
  streamGenerationEvents,
} from '@/runtime/handlers/generations';
import { pblStudyHandlers } from '@/runtime/handlers/pbl-studies';
import { pblWorkspaceHandlers } from '@/runtime/handlers/pbl-workspace';
import { pblExtrasHandlers } from '@/runtime/handlers/pbl-extras';
import { streamNotifications } from '@/runtime/handlers/notifications';
import {
  answerSessionQuestion,
  cancelSession,
  createSession,
  deleteSession,
  getSessionSnapshot,
  listSessions,
  renameSession,
  sendSessionMessage,
  streamSessionEvents,
} from '@/runtime/handlers/sessions';
import type { Authenticator } from '@/runtime/server/auth';
import {
  connectUrl,
  HOST_ENV,
  isLoopbackAddress,
  PORT_ENV,
  readListenConfig,
  type RuntimeEnv,
  type RuntimeListenConfig,
} from '@/runtime/server/config';
import { holdConnectionFile } from '@/runtime/server/connection-file';
import { generateLocalToken } from '@/runtime/server/credentials';
import type { HandlerTable } from '@/runtime/server/handler';
import { listen } from '@/runtime/server/http';
import { resolveLocalOwner } from '@/runtime/server/local-owner';
import { readServiceKey, SERVICE_KEY_ENV, serviceKeyIdentity } from '@/runtime/server/service-key';
import {
  InvalidBootConfigurationError,
  runConfigurationCheck,
} from '@/lib/server/boot-configuration-error';
import { createLogger } from '@/lib/logger';
import { setListeningRuntime } from '@/lib/server/runtime-forward/endpoint';
import { SandboxService } from '@/lib/server/sandbox/service';

const log = createLogger('Runtime');

export interface StartRuntimeOptions {
  /** Who a request comes from when it does not carry the local token. Default: the service key. */
  identity?: RuntimeIdentity;
  admission?: RuntimeAdmission;
  models?: RuntimeModels;
  events?: RuntimeEvents;
  /**
   * Start the background workers in this process (the default). Off only
   * where they already run, such as a test that drives the HTTP listener.
   */
  workers?: boolean;
  env?: RuntimeEnv;
}

export interface RuntimeHandle {
  /** Where a client on this machine connects. */
  readonly url: string;
  readonly connectionFile: string;
  /** Stop listening and remove the connection file. The workers stop on their own signal. */
  close(): Promise<void>;
}

export interface RuntimeExtensions {
  readonly identity: RuntimeIdentity;
  readonly admission: RuntimeAdmission;
  readonly models: RuntimeModels;
  readonly events: RuntimeEvents;
}

const handlers: HandlerTable = {
  ...pblStudyHandlers,
  ...pblWorkspaceHandlers,
  ...pblExtrasHandlers,
  getCapabilities,
  listGenerations,
  startGeneration,
  confirmGenerationOutline,
  holdGenerationOutline,
  retryGeneration,
  cancelGeneration,
  getGenerationSnapshot,
  streamGenerationEvents,
  listCourses,
  createCourse,
  getCourseSnapshot,
  getCourseScenes,
  renameCourse,
  moveCourse,
  deleteCourse,
  listFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  listSessions,
  createSession,
  getSessionSnapshot,
  streamSessionEvents,
  sendSessionMessage,
  answerSessionQuestion,
  cancelSession,
  renameSession,
  deleteSession,
  streamNotifications,
};

/**
 * The listen settings and the extension points, checked before anything
 * starts. Refuses a non-loopback listener that no identity protects.
 */
export function resolveRuntimeConfiguration(options: StartRuntimeOptions = {}): {
  listen: RuntimeListenConfig;
  extensions: RuntimeExtensions;
} {
  const env = options.env ?? process.env;
  let listen!: RuntimeListenConfig;
  let identity!: RuntimeIdentity;
  runConfigurationCheck(() => {
    listen = readListenConfig(env);
    identity = options.identity ?? serviceKeyIdentity(readServiceKey(env));
    if (!isLoopbackAddress(listen.host) && !identity.authenticatesRemoteCallers) {
      throw new Error(
        `${HOST_ENV}=${listen.host} accepts connections from other machines, but no credential ` +
          `for remote callers is configured. Set ${SERVICE_KEY_ENV}, or listen on 127.0.0.1.`,
      );
    }
  });
  return {
    listen,
    extensions: {
      identity,
      admission: options.admission ?? defaultAdmission,
      models: options.models ?? defaultModels,
      events: options.events ?? defaultEvents,
    },
  };
}

export async function startRuntime(options: StartRuntimeOptions = {}): Promise<RuntimeHandle> {
  const { listen: config, extensions } = resolveRuntimeConfiguration(options);

  if (options.workers !== false) {
    const { registerNode } = await import('@/lib/server/instrumentation-node');
    await registerNode('standalone');
  }

  const localOwner = resolveLocalOwner();
  const authenticator: Authenticator = {
    localToken: generateLocalToken(),
    localOwner: () => localOwner,
    identity: extensions.identity,
  };
  const listener = await listen(
    { authenticator, handlers, previews: SandboxService },
    config.host,
    config.port,
  ).catch((error: NodeJS.ErrnoException) => {
    // A setting the operator has to change, reported as one: the port is
    // taken, or the address is not one of this machine's.
    if (error.code === 'EADDRINUSE' || error.code === 'EADDRNOTAVAIL') {
      throw new InvalidBootConfigurationError(
        `Cannot listen on ${config.host}:${config.port} (${error.code}). ` +
          `Set ${PORT_ENV} to a free port, or ${HOST_ENV} to an address of this machine.`,
      );
    }
    throw error;
  });
  const { address } = listener;
  // `localhost` or a host name may resolve to more than the name suggests:
  // judge the address actually bound.
  if (!isLoopbackAddress(address.address) && !extensions.identity.authenticatesRemoteCallers) {
    await listener.close();
    throw new InvalidBootConfigurationError(
      `${HOST_ENV}=${config.host} bound ${address.address}, which is not a loopback address, ` +
        `and no credential for remote callers is configured. Set ${SERVICE_KEY_ENV}.`,
    );
  }

  const url = connectUrl(address.address, address.port);
  setListeningRuntime(isLoopbackAddress(address.address) ? url : undefined);
  if (process.env.OPENMAIC_SANDBOX_PREVIEW_ORIGIN && !config.port) {
    log.warn(
      'OPENMAIC_SANDBOX_PREVIEW_ORIGIN names the address of project previews, but the Runtime ' +
        `listens on a free port, ${address.port}, which changes at every start. Run it as a ` +
        `process of its own with a fixed ${PORT_ENV}, and point the proxy for that address at ` +
        'it. On a personal machine, remove the setting.',
    );
  }
  const connectionFile = await holdConnectionFile(config.connectionFile, {
    version: 1,
    url,
    token: authenticator.localToken,
    pid: process.pid,
    contractVersion: CONTRACT_VERSION,
    startedAt: new Date().toISOString(),
  });
  process.once('exit', connectionFile.release);
  log.info(
    `Runtime listening on ${url}` +
      (isLoopbackAddress(address.address) ? '' : ` (bound to ${address.address})`) +
      `; connection file ${config.connectionFile}`,
  );

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      connectionFile.release();
      process.off('exit', connectionFile.release);
      await listener.close();
      setListeningRuntime(undefined);
    })());
  // The workers drain on the same signals (instrumentation-node.ts); stop
  // taking requests and end the open streams at once.
  const onSignal = () => void close();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  return { url, connectionFile: config.connectionFile, close };
}
