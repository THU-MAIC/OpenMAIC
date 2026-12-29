/**
 * `startRuntime()`: the kernel's one entry point. It starts the background
 * workers (`lib/server/instrumentation-node.ts`), then the HTTP listener, and
 * writes the connection file.
 *
 * A host passes its own identity here (`./extensions.ts`); without one the
 * service key identifies remote callers.
 */
import { CONTRACT_VERSION } from '@/runtime/contract';
import type { RuntimeIdentity } from '@/runtime/extensions';
import { createAgent, deleteAgent, listAgents, updateAgent } from '@/runtime/handlers/agents';
import { getCapabilities } from '@/runtime/handlers/capabilities';
import {
  createCourse,
  deleteCourse,
  getCourseProgress,
  getCourseScenes,
  getCourseSnapshot,
  listCourses,
  addCourse,
  editCourse,
  moveCourse,
  putCourseProgress,
  renameCourse,
} from '@/runtime/handlers/courses';
import {
  listQuizAttempts,
  putQuizDraft,
  putQuizGrading,
  putQuizSubmission,
} from '@/runtime/handlers/quizzes';
import { createFolder, deleteFolder, listFolders, renameFolder } from '@/runtime/handlers/folders';
import {
  cancelGeneration,
  confirmGenerationOutline,
  getGenerationSnapshot,
  holdGenerationOutline,
  listGenerations,
  retryGeneration,
  startGeneration,
  startMediaGeneration,
  streamGenerationEvents,
} from '@/runtime/handlers/generations';
import {
  completeMaterial,
  createMaterialFolder,
  deleteMaterial,
  deleteMaterialFolder,
  getMaterialContent,
  getMaterialSnapshot,
  listMaterialFolders,
  listMaterials,
  moveMaterial,
  processMaterial,
  putMaterialPart,
  registerMaterial,
  renameMaterial,
  renameMaterialFolder,
  stopMaterialProcessing,
} from '@/runtime/handlers/materials';
import {
  checkProvider,
  getModelSettings,
  getProviderQuota,
  listProviderModels,
  updateModelSettings,
} from '@/runtime/handlers/model-settings';
import { pblReportHandlers } from '@/runtime/handlers/pbl-report';
import { pblStudyHandlers } from '@/runtime/handlers/pbl-studies';
import { pblWorkspaceHandlers } from '@/runtime/handlers/pbl-workspace';
import { streamNotifications } from '@/runtime/handlers/notifications';
import { profileHandlers } from '@/runtime/handlers/profile';
import {
  cancelExport,
  getExportContent,
  getExportSnapshot,
  listExports,
  startExport,
} from '@/runtime/handlers/exports';
import {
  cancelImport,
  completeImport,
  getImportSnapshot,
  listImports,
  putImportPart,
  registerImport,
} from '@/runtime/handlers/imports';
import {
  acknowledgePlanNotice,
  cancelPlanOrder,
  cancelPlanSignIn,
  checkPlanOrder,
  checkPlanSignIn,
  completePlanSignIn,
  disconnectPlan,
  forgetPlanRegistration,
  getPlanConnection,
  getPlanShop,
  listPlanModels,
  orderFromPlan,
  startPlanSignIn,
} from '@/runtime/handlers/plans';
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
import { getSandboxSettings, updateSandboxSettings } from '@/runtime/handlers/sandbox-settings';
import {
  addSkill,
  deleteSkill,
  downloadSkill,
  getSkill,
  listSkills,
} from '@/runtime/handlers/skills';
import {
  deleteVoice,
  listVoices,
  registerVoice,
  synthesizeSpeech,
  transcribe,
} from '@/runtime/handlers/speech';
import { getGenerationOptions, getUsage } from '@/runtime/handlers/usage';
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
import {
  ConnectionFileNotPrivateError,
  holdConnectionFile,
} from '@/runtime/server/connection-file';
import { generateLocalToken } from '@/runtime/server/credentials';
import type { HandlerTable } from '@/runtime/server/handler';
import { listen } from '@/runtime/server/http';
import { resolveLocalOwner } from '@/runtime/server/local-owner';
import { readServiceKey, SERVICE_KEY_ENV, serviceKeyIdentity } from '@/runtime/server/service-key';
import {
  InvalidBootConfigurationError,
  runConfigurationCheck,
} from '@/lib/server/boot-configuration-error';
import { createClassroomHost } from '@/lib/server/native-chat/classroom-host';
import { createLogger } from '@/lib/logger';
import { closeBeforeDatabase } from '@/lib/server/request-drain';

const log = createLogger('Runtime');

export interface StartRuntimeOptions {
  /** Who a request comes from when it does not carry the local token. Default: the service key. */
  identity?: RuntimeIdentity;
  /**
   * Start the background workers in this process (the default). Off only
   * where they already run, such as a test that drives the HTTP listener.
   */
  workers?: boolean;
  /**
   * What to do when the connection file cannot be made private to this account:
   * `required` refuses to start, `optional` goes on without it. By default it is
   * optional next to a web server, whose pages work without the file.
   */
  localClients?: 'required' | 'optional';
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
}

const handlers: HandlerTable = {
  ...pblReportHandlers,
  ...pblStudyHandlers,
  ...pblWorkspaceHandlers,
  ...profileHandlers,
  getCapabilities,
  listGenerations,
  startGeneration,
  startMediaGeneration,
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
  getCourseProgress,
  putCourseProgress,
  listQuizAttempts,
  putQuizDraft,
  putQuizSubmission,
  putQuizGrading,
  renameCourse,
  addCourse,
  editCourse,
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
  listMaterials,
  registerMaterial,
  putMaterialPart,
  completeMaterial,
  getMaterialSnapshot,
  getMaterialContent,
  renameMaterial,
  moveMaterial,
  processMaterial,
  stopMaterialProcessing,
  deleteMaterial,
  listMaterialFolders,
  createMaterialFolder,
  renameMaterialFolder,
  deleteMaterialFolder,
  listImports,
  registerImport,
  putImportPart,
  completeImport,
  cancelImport,
  getImportSnapshot,
  startExport,
  listExports,
  getExportSnapshot,
  getExportContent,
  cancelExport,
  listSkills,
  addSkill,
  getSkill,
  downloadSkill,
  deleteSkill,
  listAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  getUsage,
  getGenerationOptions,
  streamNotifications,
  getModelSettings,
  updateModelSettings,
  listProviderModels,
  checkProvider,
  getProviderQuota,
  getSandboxSettings,
  updateSandboxSettings,
  synthesizeSpeech,
  transcribe,
  listVoices,
  registerVoice,
  deleteVoice,
  getPlanConnection,
  listPlanModels,
  startPlanSignIn,
  checkPlanSignIn,
  cancelPlanSignIn,
  completePlanSignIn,
  acknowledgePlanNotice,
  forgetPlanRegistration,
  disconnectPlan,
  getPlanShop,
  orderFromPlan,
  checkPlanOrder,
  cancelPlanOrder,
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
    extensions: { identity },
  };
}

export async function startRuntime(options: StartRuntimeOptions = {}): Promise<RuntimeHandle> {
  // Set by launcher/processes.mjs, which starts the web server as well.
  const launched = !!process.env.OPENMAIC_ENTRY;
  const { localClients = launched ? 'optional' : 'required' } = options;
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
  const listener = await listen({ authenticator, handlers }, config.host, config.port).catch(
    (error: NodeJS.ErrnoException) => {
      // A setting the operator has to change, reported as one: the port is
      // taken, or the address is not one of this machine's.
      if (error.code === 'EADDRINUSE' || error.code === 'EADDRNOTAVAIL') {
        throw new InvalidBootConfigurationError(
          `Cannot listen on ${config.host}:${config.port} (${error.code}). ` +
            `Set ${PORT_ENV} to a free port, or ${HOST_ENV} to an address of this machine.`,
        );
      }
      throw error;
    },
  );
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
  const connectionFile = await holdConnectionFile(
    config.connectionFile,
    {
      version: 1,
      url,
      token: authenticator.localToken,
      pid: process.pid,
      contractVersion: CONTRACT_VERSION,
      startedAt: new Date().toISOString(),
    },
    { requirePrivate: localClients === 'required' },
  ).catch(async (error: unknown) => {
    await listener.close();
    if (error instanceof ConnectionFileNotPrivateError) {
      throw new InvalidBootConfigurationError(error.message);
    }
    throw error;
  });
  process.once('exit', connectionFile.release);
  log.info(
    `Runtime listening on ${url}` +
      (isLoopbackAddress(address.address) ? '' : ` (bound to ${address.address})`) +
      `; connection file ${config.connectionFile}`,
  );

  // The launcher gives the web server this address.
  if (launched) process.send?.({ url });

  // No command handler admits classroom work yet. Keep its lifetime local
  // to this listener, independent of any reader or agent worker.
  const classrooms = createClassroomHost(5_000);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      connectionFile.release();
      process.off('exit', connectionFile.release);
      await Promise.all([listener.close(), classrooms.close()]);
    })());
  // The workers drain on the same signals (instrumentation-node.ts), and the
  // database is closed after both; stop taking requests and end the open
  // streams at once.
  closeBeforeDatabase(close);
  const onSignal = () => void close();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  return { url, connectionFile: config.connectionFile, close };
}
