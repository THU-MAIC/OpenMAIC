import 'server-only';
import { guardedServerRuntimeStore } from '@/lib/persistence/runtime-tombstone-guard';
import { isFourStageMilestone } from '@/lib/pbl/v3/domain/project/project-schema';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import {
  createWhiteboardRuntimeService,
  WhiteboardRuntimeSessionInvariantError,
} from '@/lib/whiteboard/runtime/store';
import { foldWhiteboardRuntimeRecordsWithHistory } from '@/lib/whiteboard/runtime/fold';
import { PBL_WHITEBOARD_RUNTIME_KIND } from '@/lib/whiteboard/runtime/types';
import { BOARD_HISTORY_PAGES, type BoardWrite } from '@/lib/pbl/v3/board-presentation';
import { writeSeq } from '@/lib/pbl/v3/narration-board';
import { SandboxError } from '@/lib/sandbox/errors';
import { createPBLWhiteboardTools, pblWhiteboardTail } from '@/lib/pbl/v3/whiteboard-tools';
import { stageStep } from '@/lib/pbl/v3/presentation';
import type { LearningView } from '@/lib/pbl/v3/types';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import { currentMilestone } from '@/lib/pbl/v3/domain/orchestration/state';
import { projectFor } from './runtime';
import type { Study } from './store';
import { baseSkill } from './base-skills';
import { pblWhiteboardEnabled } from './whiteboard-config';

export interface StudyWhiteboardIds {
  studyId: string;
  stageId: string;
  ownerId: string;
  milestoneId: string;
  stageIndex: number;
}

const CACHED_BOARD_LIMIT = 128;
// A replacement learning snapshot preloads only a modest amount of optional drawing data.
// Any individual cursor position is readable from the durable log, including a very large write.
const INLINE_BYTES = 256 * 1024;
type ExplainBoard = NonNullable<LearningView['explainBoard']>;
type BoardHistory = Awaited<ReturnType<typeof foldWhiteboardRuntimeRecordsWithHistory>>;
interface CachedBoard {
  lastSeq: number | null;
  whiteboard: ExplainBoard['whiteboard'];
  pages: BoardHistory['pages'];
  writes?: BoardWrite[];
  requested?: string;
  historical: boolean;
}
// A provider replacement starts a fresh cache. Owner + classroom partitioning
// also prevents a learner claim from reusing another owner's cached contents.
const boardCaches = new WeakMap<ServerPersistenceProvider, Map<string, CachedBoard>>();

function boardCache(provider: ServerPersistenceProvider) {
  let cache = boardCaches.get(provider);
  if (!cache) {
    cache = new Map();
    boardCaches.set(provider, cache);
  }
  return cache;
}

function boardCacheKey(ids: StudyWhiteboardIds, sessionId: string) {
  return JSON.stringify([ids.ownerId, ids.stageId, sessionId]);
}

function boardSessionId(ids: Pick<StudyWhiteboardIds, 'studyId' | 'milestoneId' | 'stageIndex'>) {
  return `pbl-whiteboard:${ids.studyId}:${ids.milestoneId}:${ids.stageIndex}`;
}

export function studyWhiteboard(row: Study | StudyWhiteboardIds) {
  const ids: StudyWhiteboardIds =
    'studyId' in row
      ? (row as StudyWhiteboardIds)
      : {
          studyId: row.id,
          stageId: row.stage_id,
          ownerId: row.owner_id,
          milestoneId: currentMilestone(projectFor(row).definition, row.state)!.id,
          stageIndex: row.state.position.stageIndex,
        };
  const sessionId = boardSessionId(ids);
  const service = getServerPersistenceProvider(process.env.DATABASE_URL ?? '').then((provider) => ({
    provider,
    runtime: createWhiteboardRuntimeService({
      store: guardedServerRuntimeStore(provider.runtimeStore, provider.pool),
      scope: { kind: PBL_WHITEBOARD_RUNTIME_KIND, sessionId },
      resolveLearnerKey: () => ids.ownerId,
    }),
  }));
  return {
    sessionId,
    read: async () => (await service).runtime.read(ids.stageId),
    tail: async () => pblWhiteboardTail((await service).runtime, ids.stageId),
    tools: async (
      messageId: string,
      withExecution?: Parameters<typeof createPBLWhiteboardTools>[0]['withExecution'],
    ) => {
      const { provider, runtime } = await service;
      return createPBLWhiteboardTools({
        service: runtime,
        readGuide: () => baseSkill('pbl-explanation'),
        stageId: ids.stageId,
        learnerKey: ids.ownerId,
        sessionId,
        messageId,
        withExecution,
        onWrite: () => {
          boardCaches.get(provider)?.delete(boardCacheKey(ids, sessionId));
          return notifyDurableAgentEvent(provider.pool, {
            kind: 'session',
            sessionId: ids.studyId,
          });
        },
      });
    },
  };
}

async function readBoardHistory(
  provider: ServerPersistenceProvider,
  ids: StudyWhiteboardIds,
  historical: boolean,
  metadata: Omit<NonNullable<ExplainBoard['pages']>[number], 'whiteboard' | 'id'>,
  requested: ReadonlySet<number>,
  through?: number | null,
): Promise<CachedBoard> {
  const sessionId = boardSessionId(ids);
  const store = guardedServerRuntimeStore(provider.runtimeStore, provider.pool);
  const cache = boardCache(provider);
  const key = boardCacheKey(ids, sessionId);
  // Always recheck identity/existence, even for finished boards: a deletion,
  // tombstone or owner claim must never expose a cached board.
  const session = await store.getSession(sessionId);
  if (!session || session.learnerKey !== ids.ownerId) {
    cache.delete(key);
    return { whiteboard: null, lastSeq: null, pages: [], historical };
  }
  if (
    session.id !== sessionId ||
    session.kind !== PBL_WHITEBOARD_RUNTIME_KIND ||
    session.stageId !== ids.stageId ||
    session.status !== 'active'
  ) {
    throw new WhiteboardRuntimeSessionInvariantError(`Invalid PBL board session ${sessionId}`);
  }
  const cached = cache.get(key);
  // Finished stages are immutable. Re-read once at the handoff in case the
  // last active snapshot preceded the final write. Revisiting an active stage
  // always reads its log and compares lastSeq before reusing the fold.
  if (historical && cached?.historical) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const log = await store.listRecords(sessionId);
  const records = through === undefined ? log : log.slice(0, (through ?? -1) + 1);
  const requestKey = Array.from(requested).join(',');
  const lastSeq = records.at(-1)?.seq ?? null;
  let result: CachedBoard;
  if (cached && cached.lastSeq === lastSeq && (historical || cached.requested === requestKey)) {
    result = { ...cached, historical };
  } else {
    const writes: BoardWrite[] = [];
    const currentPuts = new Map<string, BoardWrite>();
    const { state, pages } = await foldWhiteboardRuntimeRecordsWithHistory(
      sessionId,
      records,
      requested.size
        ? (seq, op, current) => {
            if (
              op.kind === 'elements_cleared' ||
              op.kind === 'page_started' ||
              op.kind === 'legacy_snapshot_imported'
            )
              currentPuts.clear();
            else currentPuts.delete(op.kind === 'element_added' ? op.element.id : op.elementId);
            if (!requested.has(seq)) return;
            let patch: BoardWrite;
            switch (op.kind) {
              case 'element_added':
                patch = { seq, put: op.element };
                break;
              case 'code_lines_edited':
                patch = { seq, put: current.elements.find((el) => el.id === op.elementId)! };
                break;
              case 'elements_cleared':
              case 'page_started':
                patch = {
                  seq,
                  clear: { ...metadata, id: `${ids.milestoneId}:${ids.stageIndex}:${seq - 1}` },
                  ...(op.kind === 'page_started' && { import: current }),
                };
                break;
              case 'element_deleted':
                patch = { seq, remove: op.elementId };
                break;
              case 'legacy_snapshot_imported':
                patch = { seq, import: current };
                break;
            }
            writes.push(patch);
            if ('put' in patch) currentPuts.set(patch.put.id, patch);
          }
        : undefined,
    );
    // Most teaching strokes are additions still present in the final canvas. Send
    // their IDs; only edited or removed versions need separate content.
    let bytes = 0;
    const inline = writes.flatMap((write): BoardWrite[] => {
      const patch =
        'put' in write && currentPuts.get(write.put.id) === write
          ? { seq: write.seq, currentElement: write.put.id }
          : write;
      const size = Buffer.byteLength(JSON.stringify(patch)) + 1;
      if (size + bytes > INLINE_BYTES) return [];
      bytes += size;
      return [patch];
    });
    result = {
      whiteboard: state.whiteboard,
      lastSeq: state.lastSeq,
      pages: pages.slice(-BOARD_HISTORY_PAGES),
      writes: inline,
      requested: requestKey,
      historical,
    };
  }
  // A reader's historical cursor must never replace the cache of the live board.
  if (through !== undefined) return result;
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > CACHED_BOARD_LIMIT) cache.delete(cache.keys().next().value!);
  return result;
}

export async function studyExplainBoard(
  row: Study,
  conversation: LearningView['conversation'] = [],
  at?: { sessionId: string; seq: number | null },
): Promise<{ explainBoard?: ExplainBoard }> {
  if (!pblWhiteboardEnabled()) return {};
  const definition = projectFor(row).definition;
  const position = row.state.position;
  const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const pages: NonNullable<ExplainBoard['pages']> = [];
  let whiteboard: ExplainBoard['whiteboard'] = null;
  let lastSeq: number | null = null;
  let delivery: ExplainBoard['delivery'];
  const reply = conversation.findLast((entry) => entry.currentStage && entry.speaker !== 'user');
  const requested = new Set(
    reply?.parts.map(writeSeq).filter((seq): seq is number => seq !== undefined),
  );
  const currentSession = boardSessionId({
    studyId: row.id,
    milestoneId: definition.milestones[position.milestoneIndex]!.id,
    stageIndex: position.stageIndex,
  });
  if (at && (position.stageIndex < 0 || at.sessionId !== currentSession))
    throw new SandboxError('PBL_NOT_FOUND', 404, 'This board is unavailable.');
  for (let milestoneIndex = 0; milestoneIndex <= position.milestoneIndex; milestoneIndex++) {
    const milestone = definition.milestones[milestoneIndex]!;
    const stageCount =
      milestoneIndex === position.milestoneIndex
        ? position.stageIndex + 1
        : milestone.stages.length;
    for (let stageIndex = 0; stageIndex < stageCount; stageIndex++) {
      const historical =
        milestoneIndex < position.milestoneIndex || stageIndex < position.stageIndex;
      const metadata = {
        milestoneIndex,
        stageIndex,
        step: stageStep(milestone.stages[stageIndex]!, isFourStageMilestone(milestone)),
      };
      const board = await readBoardHistory(
        provider,
        {
          studyId: row.id,
          stageId: row.stage_id,
          ownerId: row.owner_id,
          milestoneId: milestone.id,
          stageIndex,
        },
        historical,
        metadata,
        historical ? new Set() : requested,
        historical ? undefined : at?.seq,
      );
      const prefix = `${milestone.id}:${stageIndex}`;
      pages.push(
        ...board.pages.map((page) => ({
          ...metadata,
          id: `${prefix}:${page.beforeClearSeq}`,
          whiteboard: page.whiteboard,
        })),
      );
      if (historical && board.whiteboard?.elements.length) {
        pages.push({ ...metadata, id: `${prefix}:final`, whiteboard: board.whiteboard });
      }
      if (!historical) {
        ({ whiteboard, lastSeq } = board);
        if (at && lastSeq !== at.seq)
          throw new SandboxError('PBL_NOT_FOUND', 404, 'This board version is unavailable.');
        delivery = { sessionId: currentSession, writes: board.writes ?? [] };
      }
      if (pages.length > BOARD_HISTORY_PAGES) pages.splice(0, pages.length - BOARD_HISTORY_PAGES);
    }
  }
  return { explainBoard: { whiteboard, lastSeq, pages, ...(at ? {} : { delivery }) } };
}
