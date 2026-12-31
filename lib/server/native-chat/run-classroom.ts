import { hasNativeWhiteboardAction } from '@/lib/chat/pi/tools/native-whiteboard';
import { createWhiteboardPreview } from '@/lib/chat/pi/whiteboard-preview';
import { isPiNativeChildSpotlightEnabled } from '@/lib/config/feature-flags';
import { createLogger } from '@/lib/logger';
import { SLIDE_ACTIONS, WHITEBOARD_ACTIONS } from '@/lib/orchestration/registry/types';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { guardedServerRuntimeStore } from '@/lib/persistence/runtime-tombstone-guard';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { getRenderServiceCapability } from '@/lib/server/render-service';
import { resolveModel } from '@/lib/server/resolve-model';
import { resolveWebFetchCapability } from '@/lib/server/web-fetch-config';
import { resolveClassroomWebSearchConfig } from '@/lib/server/web-search-config';
import { withRuntimeStorageSharedLock } from '@/lib/utils/chat-storage-lock';
import {
  EMPTY_WHITEBOARD_RUNTIME_STATE,
  foldWhiteboardRuntimeRecords,
  publicWhiteboardRuntimeState,
} from '@/lib/whiteboard/runtime/fold';
import {
  selectWhiteboardSession,
  whiteboardRuntimeSessionId,
  WhiteboardRuntimeSessionAmbiguousError,
  WhiteboardRuntimeSessionInvariantError,
} from '@/lib/whiteboard/runtime/store';
import { controlClassroomTurn, startClassroomTurn } from './admission';
import { classroomState } from './classroom-context';
import { executeNativeTurn, type PreparedTurn } from './execute-turn';
import { superviseTurn } from './turn-control';
import { boardPrefix } from './publication-board';
import { transactionStore, type Provider } from './turn-log';
import type { Material } from './turn-material';

const log = createLogger('NativeClassroom');

type Command =
  | { start: Parameters<typeof startClassroomTurn>[2] }
  | { instanceId: string; control: Parameters<typeof controlClassroomTurn>[3] };

interface Host {
  workspaceId: string | null;
  shutdown: AbortSignal;
  timeoutMs: number;
}

async function resources(workspaceId: string | null) {
  const { model, thinkingConfig, modelInfo } = await resolveModel({
    stage: 'chat-adapter',
    requireToolCalling: true,
    workspaceId,
  });
  const nativeWebSearchConfig = await resolveClassroomWebSearchConfig(workspaceId);
  // Page reading is optional. A missing connection must not select a fallback provider.
  const connection = await resolveWebFetchCapability(workspaceId).catch(() => null);
  return {
    languageModel: model,
    supportsToolImages: modelInfo?.capabilities?.vision === true,
    thinkingConfig: thinkingConfig ?? { mode: 'disabled' as const, enabled: false },
    contextWindow: modelInfo?.contextWindow,
    maxOutputTokens: modelInfo?.outputWindow,
    nativeWebSearchConfig,
    nativeWebFetch: connection
      ? { mode: 'classroom' as const, connection, workspaceId }
      : undefined,
    enableNativeChildSpotlight: isPiNativeChildSpotlightEnabled(),
  };
}

function agents({ agents, selection }: Material, withBoard: boolean): PreparedTurn['agents'] {
  const now = new Date();
  return agents.map(({ id, name, role, persona, avatar, color, priority, allowedActions }, i) => ({
    id,
    name,
    role,
    persona,
    avatar,
    color,
    priority,
    allowedActions: allowedActions.filter(
      (action) =>
        SLIDE_ACTIONS.includes(action) || (withBoard && WHITEBOARD_ACTIONS.includes(action)),
    ),
    createdAt: now,
    updatedAt: now,
    isDefault: selection.agents[i].source === 'builtin',
  }));
}

// Pin the records and their identity together, then release the connection before folding.
async function prepareBoard(provider: Provider, stageId: string, ownerId: string, vision: boolean) {
  const snapshot = withRuntimeStorageSharedLock(() =>
    provider.withTransaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const store = guardedServerRuntimeStore(transactionStore(tx), tx);
      const session = await selectWhiteboardSession(store, stageId, ownerId);
      if (!session) return { sessionId: null, basePin: null, records: [] };
      return {
        sessionId: session.id,
        basePin: await boardPrefix(tx, session.id),
        records: await store.listRecords(session.id),
      };
    }),
  );
  // Never pick a winner after an identity merge or treat an invalid board
  // as blank. A board-independent explanation can still proceed.
  const board = await snapshot.catch((error: unknown) => {
    const ambiguous = error instanceof WhiteboardRuntimeSessionAmbiguousError;
    if (!ambiguous && !(error instanceof WhiteboardRuntimeSessionInvariantError)) throw error;
    log.warn('Whiteboard unavailable for this turn', {
      reason: ambiguous ? 'ambiguous' : 'invalid',
    });
    return undefined;
  });
  if (!board) return;
  const base =
    board.sessionId === null
      ? EMPTY_WHITEBOARD_RUNTIME_STATE
      : publicWhiteboardRuntimeState(
          await foldWhiteboardRuntimeRecords(board.sessionId, board.records),
        );
  return {
    stageId,
    sessionId: board.sessionId ?? whiteboardRuntimeSessionId(stageId, ownerId),
    base,
    basePin: board.basePin,
    preview:
      vision && (await getRenderServiceCapability()).enabled
        ? createWhiteboardPreview(ownerId, stageId)
        : undefined,
  };
}

// Only the host owns the task. Readers receive the receipt alone and never
// supply a cancellation signal, credentials, previous messages or tool results.
export async function admitClassroomCommand(
  provider: Provider,
  principal: OwnerPrincipal,
  command: Command,
  host: Host,
): Promise<{ receipt: AcceptedCommand; run?: () => Promise<number> }> {
  let prepared: { config: Awaited<ReturnType<typeof resources>>; signal: AbortSignal } | undefined;
  const { shutdown, timeoutMs, workspaceId } = host;
  const preflight = async () => {
    shutdown.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
      throw new RangeError('Invalid execution deadline');
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(timeoutMs)]);
    prepared = { config: await abortable(resources(workspaceId), signal), signal };
    return signal;
  };
  const result =
    'start' in command
      ? await startClassroomTurn(provider, principal, command.start, undefined, preflight)
      : await controlClassroomTurn(
          provider,
          principal,
          command.instanceId,
          command.control,
          preflight,
        );
  const { id, seq, duplicate, material } = result;
  const receipt = { id, seq, duplicate };
  if (!material || duplicate) return { receipt };
  const writer = 'append' in result ? result : 'writer' in result ? result.writer : undefined;
  if (!writer || !prepared) throw new Error('Missing Native execution');
  const { config, signal: stop } = prepared;
  // Check each durable group (not individual tokens) and every heartbeat
  // outside the writer transaction. A stalled check cannot keep a lease alive.
  const check = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    await abortable(
      authorizeCourseRead(provider.pool, principal, material.document.stage.id),
      AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.floor(writer.leaseMs / 3)))]),
    );
  };
  const execute = async () => {
    try {
      return await superviseTurn(
        writer,
        stop,
        async (signal) => {
          // Access may have changed since delivery.
          await check(signal);
          const history = await writer.readHistory(config, signal);
          const whiteboard = material.agents.some((a) =>
            hasNativeWhiteboardAction(a.allowedActions),
          )
            ? await abortable(
                prepareBoard(
                  provider,
                  material.document.stage.id,
                  principal.ownerId,
                  config.supportsToolImages,
                ),
                signal,
              )
            : undefined;
          return executeNativeTurn(
            {
              ...config,
              ...history,
              agents: agents(material, !!whiteboard),
              whiteboard,
              session: material.session,
              storeState: classroomState(material),
            },
            {
              acceptedSeq: writer.acceptedSeq,
              async append(group, writing) {
                await check(writing);
                return writer.append(group, writing);
              },
              stop: signal,
              timeoutMs,
            },
          );
        },
        check,
      );
    } catch (error) {
      await writer.interruptIfCurrent();
      throw error;
    }
  };
  let task: Promise<number> | undefined;
  return { receipt, run: () => (task ??= execute()) };
}
