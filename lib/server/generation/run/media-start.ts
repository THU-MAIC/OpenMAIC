/**
 * Starting a media-only run: the images and videos of an existing course that
 * failed or never arrived, generated from the requests in the course's stored
 * outline. It is for the courses no ordinary run can retry them for (generated
 * in the browser by an older version, or copied with failed media).
 *
 * Such a run is `completed` from the start, with its media pending. That is
 * the state an ordinary run is in while a Retry of one image generates, so
 * everything after the start is shared with it: the claim, the media lane, the
 * write into a course its author may be editing, Retry, restart, deletion and
 * compaction. It also never makes the course read-only or unfinished.
 */
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import { courseCarriesMediaReference } from '@/lib/media/generated-media-references';
import type { MediaGenerationRequest } from '@/lib/media/types';
import { withOwnerDocuments } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { authorizeCourseWriteIn } from '@/lib/server/courses/access';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import type { GenerationRunAttributes } from '@/lib/server/generation-run-hooks/types';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import type { SceneOutline } from '@/lib/types/generation';

import { reportCommittedRunEvents } from './hook-events';
import { mediaEvent } from './media';
import { MEDIA_ELEMENT_REMOVED, mediaItemsOf } from './plan';
import { wakeGenerationRunner } from './runner';
import { admitRunCommand, admitStart, type StartRequest } from './start';
import {
  currentOwnerOf,
  findStartedGenerationRun,
  insertRunIn,
  lockCourseRunsIn,
  lockOwnerRunsIn,
  readMediaCheckpointsIn,
  provider,
  recordStartIn,
  replaceHostAttributesIn,
  reportStartedRun,
  retryMediaIn,
  RunCommandConflictError,
  startedByKeyIn,
  type CreateRunOptions,
  type StartResult,
  type StoredRun,
} from './store';
import type {
  GenerationRunInput,
  GenerationRunMediaCheckpoint,
  NewGenerationRunEvent,
} from './types';

export interface MediaStartCommand {
  courseId: string;
  elementIds: string[];
}

function mediaRunInput(command?: MediaStartCommand): GenerationRunInput {
  return {
    requirement: '',
    materialIds: [],
    interactive: false,
    taskEngine: false,
    agents: { mode: 'preset', agentIds: [] },
    outlineReview: 'auto',
    ...(command
      ? { media: { courseId: command.courseId, elementIds: [...new Set(command.elementIds)] } }
      : {}),
  };
}

/** The stored outline is opaque JSON, and an old course may hold anything in it. */
function isMediaRequest(value: unknown): value is MediaGenerationRequest {
  const request = value as Partial<MediaGenerationRequest> | null;
  return (
    (request?.type === 'image' || request?.type === 'video') &&
    typeof request.elementId === 'string' &&
    typeof request.prompt === 'string' &&
    request.prompt.length > 0
  );
}

/** The course's outlines that ask for `elementIds`, with those requests only. */
function outlinesAsking(stored: unknown, elementIds: ReadonlySet<string>): SceneOutline[] {
  const outlines = (stored as Partial<AppDocumentOutline> | undefined)?.outlines;
  if (!Array.isArray(outlines)) return [];
  return outlines.flatMap((outline) => {
    const requests: unknown = outline?.mediaGenerations;
    const mediaGenerations = (Array.isArray(requests) ? requests : [])
      .filter(isMediaRequest)
      .filter((request) => elementIds.has(request.elementId));
    return mediaGenerations.length > 0 ? [{ ...outline, mediaGenerations }] : [];
  });
}

type MediaType = GenerationRunMediaCheckpoint['mediaType'];

/** An element that failed in `run`, to be generated again there. */
interface MediaRetry {
  run: StoredRun;
  elementId: string;
}

const retryKey = ({ run, elementId }: MediaRetry) => `${run.id}:${elementId}`;

/**
 * What must be checked outside the transaction before it may commit: the models
 * of the media it generates, the host for each Retry and, for a new run, the
 * limits and the host.
 */
class NeedsAdmission extends Error {
  constructor(
    readonly mediaTypes: MediaType[],
    readonly retries: MediaRetry[],
    readonly newRun: boolean,
  ) {
    super();
  }
}

/**
 * Generate images and videos of a course the principal owns, once per
 * `commandId`. An element a run of the course already works on is left to it,
 * and one that run can retry is retried there, so an element never has two
 * writers; the others go into one new run. The host admits both as it does an
 * ordinary Retry and start, and when it refuses one of them nothing is done. An
 * element the course no longer waits for is left out.
 *
 * Answers the new run, or the existing one when nothing new was needed. Throws
 * `DocumentNotFoundError` for a course the principal does not own, a
 * `RunCommandConflictError`, or what {@link admitStart} throws.
 */
export async function startMediaGenerationOnce(
  command: MediaStartCommand,
  commandId: string,
  start: StartRequest,
): Promise<StartResult> {
  const { principal } = start;
  const { ownerId } = principal;
  const { courseId } = command;
  const input = mediaRunInput(command);
  const seen = await findStartedGenerationRun(ownerId, input, commandId);
  if (seen) return seen;

  // Only the models this command uses: a course's image does not wait for its video model.
  const authorized = new Set<MediaType>();
  // The Retries the host let through, and what it attached to their runs.
  const admitted = new Set<string>();
  const attached = new Map<string, GenerationRunAttributes>();
  let options: CreateRunOptions | undefined;
  let created: { run: StoredRun; events: NewGenerationRunEvent[] } | undefined;
  const attempt = () =>
    withOwnerDocuments(principal, async (documents, transaction) => {
      const tx = transaction.db;
      await lockOwnerRunsIn(tx, ownerId);
      const repeated = await startedByKeyIn(tx, ownerId, input, commandId);
      if (repeated) return repeated;
      // Held to the end: every write of a run into the course takes this row
      // first, so the document and the runs read below agree.
      await authorizeCourseWriteIn(transaction, courseId);
      const document = await documents.loadDocument(courseId);
      const waitsFor = (elementId: string) =>
        document !== null && courseCarriesMediaReference(document, elementId);

      const runs = await lockCourseRunsIn(tx, ownerId, courseId);
      // The scenes of a course still being generated may not be there yet.
      const producing = runs.some((run) => run.state !== 'completed');
      const wanted = input.media!.elementIds.filter((id) => producing || waitsFor(id));
      if (wanted.length === 0) {
        throw new RunCommandConflictError('media', 'The course is not waiting for this media');
      }

      const checkpoints = await readMediaCheckpointsIn(
        tx,
        runs.map((run) => run.id),
        wanted,
      );
      let existing: Omit<StartResult, 'duplicate'> | undefined;
      const open = new Set<string>();
      const generates = new Set<MediaType>();
      const retries: MediaRetry[] = [];
      for (const elementId of wanted) {
        const holder = runs.find((run) => checkpoints.get(run.id)?.has(elementId));
        const checkpoint = holder && checkpoints.get(holder.id)!.get(elementId)!;
        // That run is finished with the element, but the course waits for it again
        // (the author undid the change).
        const over =
          checkpoint?.status === 'done' ||
          (checkpoint?.status === 'failed' && checkpoint.errorCode === MEDIA_ELEMENT_REMOVED);
        if (!holder || over) {
          open.add(elementId);
          continue;
        }
        const retried = checkpoint!.status === 'failed' || checkpoint!.status === 'skipped';
        if (retried) {
          generates.add(checkpoint!.mediaType);
          retries.push({ run: holder, elementId });
        }
        const { state, seq } = retried ? await retryMediaIn(tx, holder, elementId) : holder;
        existing = { runId: holder.id, state, seq };
      }
      // Undoes the retries above; the attempt after the checks makes them again.
      const requireAdmission = async (newRun: boolean) => {
        const unchecked = [...generates].filter((type) => !authorized.has(type));
        const unasked = getGenerationRunHooks().authorizeStart
          ? retries.filter((retry) => !admitted.has(retryKey(retry)))
          : [];
        if (unchecked.length > 0 || unasked.length > 0 || (newRun && !options)) {
          throw new NeedsAdmission(unchecked, unasked, newRun);
        }
        for (const runId of new Set(retries.map(({ run }) => run.id))) {
          const attributes = attached.get(runId);
          if (attributes) await replaceHostAttributesIn(tx, runId, attributes);
        }
      };
      if (open.size === 0) {
        await requireAdmission(false);
        return recordStartIn(tx, input, commandId, existing!);
      }

      if (producing) {
        throw new RunCommandConflictError(
          'media',
          'The course is still being generated; its generation has not reached this media yet',
        );
      }
      const outlines = outlinesAsking(document?.outline, open);
      const requested = new Map(
        mediaItemsOf(outlines).map(({ request }) => [request.elementId, request.type]),
      );
      const unknown = [...open].find((elementId) => !requested.has(elementId));
      if (unknown !== undefined) {
        throw new RunCommandConflictError(
          'media',
          `The course's outline does not ask for the media element ${unknown}`,
        );
      }
      for (const mediaType of requested.values()) generates.add(mediaType);
      await requireAdmission(true);
      const media = Object.fromEntries(
        [...requested].map(([elementId, mediaType]): [string, GenerationRunMediaCheckpoint] => [
          elementId,
          { mediaType, status: 'queued' },
        ]),
      );
      const events: NewGenerationRunEvent[] = [
        ...Object.entries(media).map(([elementId, checkpoint]) =>
          mediaEvent(elementId, checkpoint),
        ),
        { type: 'completed', data: { stageId: courseId } },
        { type: 'state', data: { state: 'completed', step: null } },
      ];
      const run = await insertRunIn(tx, ownerId, input, options!, {
        state: 'completed',
        stageId: courseId,
        outline: { outlines, languageDirective: '', taskEngineMode: false },
        media,
        events,
      });
      created = { run, events };
      return recordStartIn(tx, input, commandId, { runId: run.id, state: run.state, seq: run.seq });
    });
  let result: StartResult | undefined;
  while (!result) {
    try {
      result = await attempt();
    } catch (error) {
      if (!(error instanceof NeedsAdmission)) throw error;
      try {
        await assertWorkspaceModelsAuthorized(ownerId, error.mediaTypes);
        for (const type of error.mediaTypes) authorized.add(type);
        for (const retry of error.retries) {
          const { run, elementId } = retry;
          const hostAttributes = attached.get(run.id) ?? run.hostAttributes;
          const admission = await admitRunCommand('retry', { ...run, hostAttributes }, start, {
            elementId,
          });
          if (admission?.attributes) attached.set(run.id, admission.attributes);
          admitted.add(retryKey(retry));
        }
        if (error.newRun) options ??= await admitStart(ownerId, input, start);
      } catch (refusal) {
        // None of these refuses the repeat of a start accepted meanwhile.
        const accepted = await findStartedGenerationRun(ownerId, input, commandId);
        if (accepted) return accepted;
        throw refusal;
      }
    }
  }
  if (created) {
    reportStartedRun(created.run);
    reportCommittedRunEvents(created.run, created.events, currentOwnerOf);
  }
  wakeGenerationRunner();
  return result;
}

/** The session turn already admitted this call. Keep its attributes through a takeover. */
export async function startChatVideo(
  ownerId: string,
  video: NonNullable<GenerationRunInput['chatVideo']>,
  attributes: GenerationRunAttributes,
): Promise<void> {
  const { stageId } = video.options;
  await provider();
  await withOwnerTransaction({ source: 'background', ownerId }, async (tx) => {
    await authorizeCourseWriteIn(tx, stageId);
    await insertRunIn(
      tx.db,
      ownerId,
      { ...mediaRunInput(), chatVideo: video },
      {
        id: video.ref,
        attributes,
        maxActiveRunsPerOwner: Infinity,
        maxWaitingRunsPerOwner: Infinity,
      },
      {
        // No course work or public Retry. Older workers skip ended runs,
        // while media_pending protects the task from their compactor.
        state: 'ended',
        stageId,
        outline: { outlines: [], languageDirective: '', taskEngineMode: false },
        media: { [video.ref]: { mediaType: 'video', status: 'queued' } },
        events: [],
      },
    );
  });
  wakeGenerationRunner();
}
