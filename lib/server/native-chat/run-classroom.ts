import { isProviderKeyRequired } from '@/lib/ai/providers';
import { isPiNativeChildSpotlightEnabled } from '@/lib/config/feature-flags';
import { SLIDE_ACTIONS } from '@/lib/orchestration/registry/types';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { resolveModel } from '@/lib/server/resolve-model';
import { resolveWebFetchCapability } from '@/lib/server/web-fetch-config';
import { resolveClassroomWebSearchConfig } from '@/lib/server/web-search-config';
import { controlClassroomTurn, startClassroomTurn } from './admission';
import { classroomState } from './classroom-context';
import { executeNativeTurn, type PreparedTurn } from './execute-turn';
import { superviseTurn } from './turn-control';
import type { Provider } from './turn-log';
import type { Material } from './turn-material';

type Command =
  | { start: Parameters<typeof startClassroomTurn>[2] }
  | { instanceId: string; control: Parameters<typeof controlClassroomTurn>[3] };

interface Host {
  workspaceId: string | null;
  shutdown: AbortSignal;
  timeoutMs: number;
}

async function resources(workspaceId: string | null) {
  const { model, providerId, apiKey, thinkingConfig, modelInfo } = await resolveModel({
    stage: 'chat-adapter',
    requireToolCalling: true,
    workspaceId,
  });
  if (isProviderKeyRequired(providerId) && !apiKey) throw new Error('API key is required');
  const nativeWebSearchConfig = await resolveClassroomWebSearchConfig(workspaceId);
  // Page reading is optional. A missing connection must not select a fallback provider.
  const connection = await resolveWebFetchCapability(workspaceId).catch(() => null);
  return {
    languageModel: model,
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

function agents({ agents, selection }: Material): PreparedTurn['agents'] {
  const now = new Date();
  return agents.map(({ id, name, role, persona, avatar, color, priority, allowedActions }, i) => ({
    id,
    name,
    role,
    persona,
    avatar,
    color,
    priority,
    allowedActions: allowedActions.filter((action) => SLIDE_ACTIONS.includes(action)),
    createdAt: now,
    updatedAt: now,
    isDefault: selection.agents[i].source === 'builtin',
  }));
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
  // outside the writer transaction. A stalled library cannot keep a lease alive.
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
          // Execution may have waited for a host slot after delivery.
          await check(signal);
          const history = await writer.readHistory(config, signal);
          return executeNativeTurn(
            {
              ...config,
              ...history,
              agents: agents(material),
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
