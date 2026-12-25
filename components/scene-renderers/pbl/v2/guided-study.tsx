'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { hydratePBLScenesFromRuntime } from '@/lib/pbl/v2/runtime/hydration';
import {
  markGuidedCourseManaged,
  markLegacyGuidedCourse,
} from '@/lib/pbl/v2/runtime/managed-course';
import { isPBLProjectV2, type PBLProjectV2, type PBLUiPhase } from '@/lib/pbl/v2/types';
import { useStageStore } from '@/lib/store/stage';
import { sendCommand } from '@/lib/utils/runtime-command';
import {
  createRuntimeClient,
  readFrames,
  RuntimeApiError,
  type PblStudy,
  type PblStudyFrame,
  type LaunchPblStudyInput,
  type SubmitPblStudyInput,
} from '@/runtime/contract/generated/sdk';
import type { StreamDisplayState, SimPhase } from './use-instructor-stream';

const controls = {
  complete_pending_task: 'confirmPblTask',
  continue_handover: 'continuePblMilestone',
  enter_scenario: 'enterPblScenario',
  complete_act: 'finishPblAct',
  reset: 'restartPblProject',
  resume: 'resumePblStep',
} as const;
type Intent =
  | { action: keyof typeof controls }
  | { action: 'launch'; priorQuizResults?: LaunchPblStudyInput['body']['priorQuizResults'] }
  | { action: 'message'; microtaskId: string; text: string }
  | { action: 'submit'; submission: Omit<SubmitPblStudyInput['body'], 'revision' | 'uiLocale'> };

export function createProjectClient(send: typeof fetch) {
  const runtime = createRuntimeClient({
    baseUrl: '/api',
    fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('x-openmaic-sandbox', '1');
      return send(url, { ...init, headers });
    },
  });
  return {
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
          case 'launch':
            return runtime.launchPblStudy(
              { ...input, body: { ...body, priorQuizResults: intent.priorQuizResults } },
              { signal },
            );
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

function accessLost(error: unknown) {
  return error instanceof RuntimeApiError && [401, 403, 404, 409].includes(error.status);
}

const client = createProjectClient((url, init) => fetch(url, init));
type Draft = Extract<PblStudyFrame, { type: 'observed' }>['draft'];
interface ProjectControls {
  act: (intent: Intent) => Promise<boolean>;
  busy: boolean;
  stream: StreamDisplayState | null;
  speaker: SimPhase;
  retryable: boolean;
  revision: number;
  error: ReactNode;
}
const Controls = createContext<ProjectControls | null>(null);
export const useGuidedStudy = () => useContext(Controls);

interface Props {
  courseId: string;
  sceneId: string;
  children: (project: PBLProjectV2, navigate: (project: PBLProjectV2) => void) => ReactNode;
  legacy: ReactNode;
}

/** Keep personal snapshots out of the editable course, its undo history and autosave. */
export function GuidedStudy({ courseId, sceneId, children, legacy }: Props) {
  const { locale, t } = useI18n();
  const [study, setStudy] = useState<PblStudy>();
  const [draft, setDraft] = useState<Draft>();
  const [phase, setPhase] = useState<PBLUiPhase>();
  const [fallback, setFallback] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reconnect, setReconnect] = useState(0);
  const [sending, setSending] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);

  function accept(next: PblStudy) {
    if (!isPBLProjectV2(next.view.guided?.project)) throw new Error('Expected project progress');
    setStudy((prev) =>
      prev && prev.view.id === next.view.id && prev.seq >= next.seq ? prev : next,
    );
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    const switchOwner = () => {
      controller.abort();
      setStudy(undefined);
      setPhase(undefined);
      setDraft(undefined);
      setFailed(false);
      setSending(false);
      sendingRef.current = false;
      setFallback(false);
      setReconnect((x) => x + 1);
    };
    window.addEventListener('auth-change', switchOwner);
    async function start() {
      const {
        resource: { id },
      } = await client.open(courseId, sceneId, signal);
      if (signal.aborted) return;
      markGuidedCourseManaged(courseId);
      const snapshot = await client.read(id, signal);
      if (signal.aborted) return;
      accept(snapshot);
      setFailed(false);
      while (!signal.aborted) {
        try {
          for await (const frame of client.follow(id, signal)) {
            if (signal.aborted) return;
            if (frame.type === 'snapshot') accept(frame);
            else setDraft(frame.draft);
          }
        } catch (error) {
          if (signal.aborted) return;
          if (accessLost(error)) throw error;
        }
        if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    void start()
      .catch(async (error) => {
        if (signal.aborted) return;
        // Only an explicit refusal *before* any handoff can leave the original
        // browser in charge. A network failure or expired share never can.
        if (
          error instanceof RuntimeApiError &&
          error.code === 'PBL_HISTORY_CONFLICT' &&
          markLegacyGuidedCourse(courseId)
        ) {
          const scene = useStageStore.getState().scenes.find((s) => s.id === sceneId);
          if (scene) {
            const [restored] = await hydratePBLScenesFromRuntime(courseId, [scene]);
            if (signal.aborted) return;
            useStageStore.getState().updateScene(sceneId, { content: restored.content });
            setFallback(true);
            return;
          }
        }
        if (accessLost(error)) {
          setStudy(undefined);
          setDraft(undefined);
          setPhase(undefined);
        }
        setFailed(true);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      window.removeEventListener('auth-change', switchOwner);
    };
  }, [courseId, sceneId, reconnect]);

  if (fallback) return legacy;
  const guided = study?.view.guided;
  if (!study || !guided || !isPBLProjectV2(guided.project))
    return (
      <div role="status" className="flex h-full items-center justify-center gap-3">
        {failed ? (
          <>
            <span>{t('sandbox.loadFailed')}</span>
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
  const busy = study.view.busy || sending;
  const act = async (intent: Intent) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy || sendingRef.current) return false;
    if (guided.retryable && intent.action !== 'resume' && intent.action !== 'reset') return false;
    // Returning from the local cover is navigation. The Runtime already
    // has an active workspace and must not replay the opening turn.
    if (intent.action === 'launch' && project.uiPhase === 'workspace') return true;
    sendingRef.current = true;
    setSending(true);
    let accepted = false;
    try {
      await client.act(study, locale, intent, signal);
      accepted = true;
      if (!signal.aborted) {
        if (intent.action === 'launch' || intent.action === 'reset') setPhase(undefined);
        setFailed(false);
      }
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      try {
        const latest = await client.read(study.view.id, signal);
        if (!signal.aborted) accept(latest);
      } catch {
        // A lost snapshot must not turn an accepted command into a resubmission.
        if (!signal.aborted) setReconnect((x) => x + 1);
      }
      if (lifetime.current?.signal === signal) {
        sendingRef.current = false;
        setSending(false);
      }
    }
    return accepted && !signal.aborted;
  };
  const activeDraft = draft?.revision === study.seq ? draft : undefined;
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
  const uiPhase = project.uiPhase === 'hero' ? 'hero' : (phase ?? project.uiPhase);
  const error = failed && (
    <div role="alert" className="flex gap-2 bg-background p-2">
      {t('sandbox.requestFailed')}
      <button type="button" onClick={() => setFailed(false)}>
        {t('common.close')}
      </button>
    </div>
  );
  return (
    <Controls.Provider
      value={{
        act,
        busy,
        stream,
        speaker: activeDraft?.speaker ?? null,
        retryable: guided.retryable,
        revision: study.view.revision,
        error,
      }}
    >
      {uiPhase !== 'workspace' && error}
      {children(project.uiPhase === uiPhase ? project : { ...project, uiPhase }, (next) =>
        setPhase(next.uiPhase === project.uiPhase ? undefined : next.uiPhase),
      )}
    </Controls.Provider>
  );
}
