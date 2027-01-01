'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { errorText } from '@/lib/i18n/error-text';
import { learnerTurn } from '@/lib/runtime/learner-key';
import { isPBLProjectV2, type PBLProjectV2, type PBLUiPhase } from '@/lib/pbl/v2/types';
import {
  flushStageSave,
  hasQueuedWholeDocumentChange,
  hasUnsavedSceneEdit,
  isStageWriteInFlight,
  useStageStore,
} from '@/lib/store/stage';
import type { PBLContent } from '@/lib/types/stage';
import { sendCommand } from '@/lib/utils/runtime-command';
import {
  createRuntimeClient,
  readFrames,
  RuntimeApiError,
  type PblProject,
  type PblStudy,
  type PblStudyFrame,
  type SubmitPblStudyInput,
} from '@/runtime/contract/generated/sdk';
import { ProjectHero } from '../project-hero';
import type { StreamDisplayState, SimPhase } from './use-instructor-stream';

const controls = {
  launch: 'launchPblStudy',
  complete_pending_task: 'confirmPblTask',
  continue_handover: 'continuePblMilestone',
  enter_scenario: 'enterPblScenario',
  complete_act: 'finishPblAct',
  reset: 'restartPblProject',
  resume: 'resumePblStep',
} as const;
type Intent =
  | { action: keyof typeof controls }
  | { action: 'message'; microtaskId: string; text: string }
  | { action: 'submit'; submission: Omit<SubmitPblStudyInput['body'], 'revision' | 'uiLocale'> };

export function createProjectClient(send: typeof fetch) {
  const runtime = createRuntimeClient({
    baseUrl: '/api',
    fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('x-openmaic-sandbox', '1');
      return send(url, { ...init, headers, cache: 'no-store' });
    },
  });
  return {
    preview: (courseId: string, sceneId: string, signal: AbortSignal) =>
      runtime.getPblProject({ courseId, sceneId }, { signal }),
    open: (courseId: string, sceneId: string, signal: AbortSignal) =>
      sendCommand('open-project', (idempotencyKey) =>
        runtime.openPblStudy({ idempotencyKey, body: { courseId, sceneId } }, { signal }),
      ),
    read: (id: string, signal: AbortSignal) => runtime.getPblStudy({ id }, { signal }),
    async *follow(id: string, signal: AbortSignal) {
      const stream = await runtime.streamPblStudyEvents({ id }, { signal });
      yield* readFrames<PblStudyFrame>(stream);
    },
    act(study: PblStudy, uiLocale: string, intent: Intent, signal: AbortSignal) {
      const { id, revision } = study.view;
      return sendCommand('project-' + intent.action, (idempotencyKey) => {
        const input = { id, idempotencyKey };
        const body = { revision, uiLocale };
        switch (intent.action) {
          case 'message':
            return runtime.messagePblStudy(
              { ...input, body: { ...body, text: intent.text, microtaskId: intent.microtaskId } },
              { signal },
            );
          case 'submit':
            return runtime.submitPblStudy(
              { ...input, body: { ...body, ...intent.submission } },
              { signal },
            );
          default:
            return runtime[controls[intent.action]]({ ...input, body }, { signal });
        }
      });
    },
  };
}

function studyFailure(error: unknown) {
  return { code: error instanceof RuntimeApiError ? error.code : undefined };
}

function accessLost(error: unknown) {
  return error instanceof RuntimeApiError && [401, 403, 404, 409].includes(error.status);
}

const client = createProjectClient((url, init) => fetch(url, init));
type Draft = Extract<PblStudyFrame, { type: 'observed' }>['draft'];
interface ProjectControls {
  /** The submission dialog presents its own refusal while it holds the draft. */
  act: (intent: Intent, onRefused?: (message: string) => void) => Promise<boolean>;
  busy: boolean;
  stream: StreamDisplayState | null;
  speaker: SimPhase;
  previous?: NonNullable<Draft>['previous'];
  failureCode?: string;
  retryable: boolean;
  revision: number;
  error: ReactNode;
}
const Controls = createContext<ProjectControls | null>(null);
export const useGuidedStudy = () => useContext(Controls);

interface Props {
  courseId: string;
  sceneId: string;
  design: PBLContent;
  children: (project: PBLProjectV2, navigate: (project: PBLProjectV2) => void) => ReactNode;
}

/** Keep personal snapshots out of the editable course, its undo history and autosave. */
export function GuidedStudy({ courseId, sceneId, design, children }: Props) {
  const { locale, t } = useI18n();
  const [preview, setPreview] = useState<PblProject['hero']>();
  const [study, setStudy] = useState<PblStudy>();
  const [draft, setDraft] = useState<Draft>();
  const [phase, setPhase] = useState<{ attempt: string; value: PBLUiPhase }>();
  const [failure, setFailure] = useState<{ code?: string }>();
  const [reconnect, setReconnect] = useState(0);
  const [sending, setSending] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  // A cover follows edits to the page. A launch in progress or an existing
  // study owns its connection and its drafts even when the author edits it.
  const [previewDesign, setPreviewDesign] = useState(design);
  if (!study && !sending && previewDesign !== design) {
    setPreviewDesign(design);
    setPreview(undefined);
    setFailure(undefined);
  }

  function accept(next: PblStudy) {
    if (!isPBLProjectV2(next.view.guided?.project)) throw new Error('Expected project progress');
    setStudy((prev) =>
      prev && prev.view.id === next.view.id && prev.seq >= next.seq ? prev : next,
    );
  }

  const clearStudy = useCallback(() => {
    lifetime.current?.abort();
    setPreview(undefined);
    setStudy(undefined);
    setPhase(undefined);
    setDraft(undefined);
    setSending(false);
    sendingRef.current = false;
  }, []);

  const fail = useCallback(
    (error: unknown) => {
      if (accessLost(error)) clearStudy();
      setPreview(undefined);
      setFailure(studyFailure(error));
    },
    [clearStudy],
  );

  const connect = useCallback(
    async (signal: AbortSignal, existingId?: string | null) => {
      const id = existingId ?? (await client.open(courseId, sceneId, signal)).resource.id;
      if (signal.aborted) return;
      const snapshot = await client.read(id, signal);
      if (signal.aborted) return;
      accept(snapshot);
      setPreview(undefined);
      setFailure(undefined);

      async function follow() {
        while (!signal.aborted) {
          try {
            for await (const frame of client.follow(id, signal)) {
              if (signal.aborted) return;
              if (frame.type === 'snapshot') accept(frame);
              else setDraft(frame.draft);
            }
          } catch (error) {
            if (signal.aborted) return;
            if (accessLost(error)) return fail(error);
          }
          if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      void follow();
      return snapshot;
    },
    [courseId, sceneId, fail],
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    const switchOwner = () => {
      clearStudy();
      setFailure(undefined);
      setReconnect((x) => x + 1);
    };
    window.addEventListener('auth-change', switchOwner);
    let stopWaiting: (() => void) | undefined;
    async function start() {
      // A duplicate or restored page is a structural edit. Until it lands,
      // the Runtime cannot distinguish it from a missing page.
      const pending = () =>
        hasQueuedWholeDocumentChange(courseId) || hasUnsavedSceneEdit(courseId, sceneId);
      if (pending()) {
        await flushStageSave().catch(() => {
          if (!signal.aborted) setFailure({});
        });
        if (signal.aborted) return;
        // A whole-course save can still be in flight outside the flush.
        // A failed write also stays queued for the editor's regular retry.
        if (pending()) {
          if (!isStageWriteInFlight(courseId)) setFailure({});
          stopWaiting = useStageStore.subscribe((state, previous) => {
            if (signal.aborted || state.stageSyncRequest === previous.stageSyncRequest) return;
            if (pending()) return;
            stopWaiting?.();
            setFailure(undefined);
            setReconnect((x) => x + 1);
          });
          return;
        }
      }
      const { studyId, started, hero } = await client.preview(courseId, sceneId, signal);
      if (signal.aborted) return;
      // Viewing a new project must not pin this version of the lesson.
      // Older browser progress may need adoption before it has a study id.
      if (!studyId && !started) setPreview(hero);
      else await connect(signal, studyId);
    }
    void start().catch((error) => {
      if (!signal.aborted) fail(error);
    });
    return () => {
      controller.abort();
      stopWaiting?.();
      window.removeEventListener('auth-change', switchOwner);
    };
  }, [courseId, sceneId, previewDesign, reconnect, clearStudy, connect, fail]);

  const guided = study?.view.guided;
  const busy = !!study?.view.busy || sending;
  const turn = learnerTurn();
  const act: ProjectControls['act'] = async (intent, onRefused) => {
    if (turn !== learnerTurn()) return false;
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy || sendingRef.current) return false;
    if (guided?.retryable && intent.action !== 'resume' && intent.action !== 'reset') return false;
    // Returning from the local cover is navigation. The Runtime already
    // has an active workspace and must not replay the opening turn.
    if (intent.action === 'launch' && guided?.project.uiPhase === 'workspace') return true;
    sendingRef.current = true;
    setSending(true);
    let current = study;
    let accepted = false;
    try {
      if (!current) {
        const opened = await connect(signal);
        if (!opened || signal.aborted) return false;
        // Another tab may have started the project while this cover was open.
        if (
          opened.view.busy ||
          opened.view.guided?.retryable ||
          opened.view.guided?.project.uiPhase !== 'hero'
        )
          return true;
        current = opened;
      }
      await client.act(current, locale, intent, signal);
      accepted = true;
      if (!signal.aborted) {
        if (intent.action === 'launch' || intent.action === 'reset') setPhase(undefined);
        setFailure(undefined);
      }
    } catch (error) {
      if (!signal.aborted) {
        if (!current) fail(error);
        else if (onRefused)
          onRefused(errorText(t, studyFailure(error).code, 'sandbox.requestFailed'));
        else setFailure(studyFailure(error));
      }
    } finally {
      if (current && !signal.aborted) {
        try {
          const latest = await client.read(current.view.id, signal);
          if (!signal.aborted) accept(latest);
        } catch (error) {
          if (!signal.aborted) {
            // Revision conflicts on a command keep the draft. Refusal of the
            // read itself means this page must no longer show personal work.
            if (accessLost(error)) {
              fail(error);
            } else {
              // A lost snapshot must not turn an accepted command into a resubmission.
              setReconnect((x) => x + 1);
            }
          }
        }
      }
      if (lifetime.current?.signal === signal) {
        sendingRef.current = false;
        setSending(false);
      }
    }
    return accepted && !signal.aborted;
  };
  if (preview && !study) {
    const launch = () => void act({ action: 'launch' });
    return (
      <ProjectHero
        details={preview}
        started={false}
        launching={sending}
        onStart={launch}
        onContinue={launch}
      />
    );
  }
  const message =
    failure &&
    (failure.code === 'PBL_HISTORY_CONFLICT'
      ? t('pbl.v2.guidedHistoryConflict')
      : errorText(t, failure.code, 'sandbox.requestFailed'));
  if (!study || !guided || !isPBLProjectV2(guided.project))
    return (
      <div role="status" className="flex h-full items-center justify-center gap-3">
        {failure ? (
          <>
            <span>{message}</span>
            <button type="button" onClick={() => setReconnect((x) => x + 1)}>
              {t('common.retry')}
            </button>
          </>
        ) : (
          t('common.loading')
        )}
      </div>
    );
  const project = guided.project;
  const activeDraft = study.view.busy && draft?.revision === study.seq ? draft : undefined;
  const status =
    guided.phase === 'eval-task' ||
    guided.phase === 'eval-milestone' ||
    guided.phase === 'eval-final'
      ? guided.phase
      : 'instructor';
  const stream = busy
    ? ({
        status,
        draftAssistant: activeDraft?.text ?? '',
        streamCommittedOutput: false,
      } satisfies StreamDisplayState)
    : null;
  // Local navigation and unsent drafts belong to one attempt, even if a
  // reconnect jumps straight from the old report into the next workspace.
  const attempt = study.view.id + ':' + (project.runtimeResetEpoch ?? 0);
  const uiPhase =
    project.uiPhase !== 'hero' && phase?.attempt === attempt ? phase.value : project.uiPhase;
  const error = failure && (
    <div role="alert" className="flex gap-2 bg-background p-2">
      {message}
      <button type="button" onClick={() => setFailure(undefined)}>
        {t('common.close')}
      </button>
    </div>
  );
  return (
    <Controls.Provider
      key={attempt}
      value={{
        act,
        busy,
        stream,
        speaker: activeDraft?.speaker ?? null,
        previous: activeDraft?.previous,
        failureCode: guided.failureCode,
        retryable: guided.retryable,
        revision: study.view.revision,
        error,
      }}
    >
      {uiPhase !== 'workspace' && error}
      {children(project.uiPhase === uiPhase ? project : { ...project, uiPhase }, (next) =>
        setPhase(
          next.uiPhase === project.uiPhase || project.uiPhase === 'hero'
            ? undefined
            : { attempt, value: next.uiPhase },
        ),
      )}
    </Controls.Provider>
  );
}
