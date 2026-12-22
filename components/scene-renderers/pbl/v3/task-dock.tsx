'use client';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useImperativeHandle,
  type ReactNode,
  type Ref,
} from 'react';
import { Check, ChevronUp, ListTodo, LoaderCircle, X } from 'lucide-react';
import { stageOpened } from '@/lib/pbl/v3/domain/orchestration/transition';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  continueActionLabel,
  hasTaskDrawer,
  learningProgress,
  learningStep,
} from '@/lib/pbl/v3/presentation';
import type { LearningView } from '@/lib/pbl/v3/types';
import { DismissibleDetails } from './dismissible-details';

export interface TaskDockHandle {
  open: () => void;
}

function formStatus(
  view: LearningView,
  changedDecision: boolean,
  pending: string | null,
  t: ReturnType<typeof useI18n>['t'],
) {
  const saved = view.state.collected[view.state.position.milestoneId ?? ''];
  if (view.decisions.length && stageOpened(view.state)) {
    const total = view.decisions.length;
    const done = view.decisions.filter(({ id }) =>
      saved?.decisions.some((entry) => entry.id === id),
    ).length;
    if (pending === 'decide') return { kind: 'busy', label: t('pblV3.submitting') };
    if (changedDecision) return { kind: 'todo', label: t('pblV3.decisionUnsaved') };
    if (done === total) return { kind: 'complete', label: t('pblV3.taskStatus.decisionsDone') };
    return {
      kind: 'todo',
      label: done
        ? t('pblV3.taskStatus.decisionProgress', { done, total })
        : t('pblV3.journey.decisionForm'),
    };
  }
  if (view.questions.length && (saved?.quiz || view.actions.includes('quiz'))) {
    if (pending === 'quiz') return { kind: 'busy', label: t('pblV3.submitting') };
    if (saved?.quiz?.passed) return { kind: 'complete', label: t('pblV3.taskStatus.quizDone') };
    return {
      kind: 'todo',
      label: t(saved?.quiz ? 'pblV3.taskStatus.quizRevise' : 'classroomEnd.actions.doQuiz'),
    };
  }
  return null;
}

/** Task details float over the transcript; they never push the composer out of view. */
export function TaskDock({
  view,
  children,
  activity,
  action,
  summary,
  decisionChanged = false,
  pendingAction = null,
  working = false,
  modalActive = false,
  actionDisabled = false,
  exitHeld = false,
  ref,
}: {
  view: LearningView;
  children: ReactNode;
  activity?: ReactNode;
  action: ReactNode;
  summary?: ReactNode;
  decisionChanged?: boolean;
  pendingAction?: string | null;
  working?: boolean;
  modalActive?: boolean;
  actionDisabled?: boolean;
  /** The tutor still has the floor: the step's exit waits until the reply has been told. */
  exitHeld?: boolean;
  ref?: Ref<TaskDockHandle>;
}) {
  const { t } = useI18n();
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const key = `${view.id}:${view.state.position.milestoneId}:${view.state.position.stageIndex}`;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const hasDrawer = hasTaskDrawer(view);
  const open = hasDrawer && openKey === key;
  const progress = learningProgress(view);
  const step = learningStep(view);
  const milestone = view.milestones?.find((item) => item.id === view.state.position.milestoneId);
  const fourStage = view.state.journey === 'four-stage';
  const form = fourStage ? formStatus(view, decisionChanged, pendingAction, t) : null;
  const taskStatus =
    fourStage &&
    (summary ??
      (form && (
        <span role="status" aria-atomic="true" className="inline-flex min-w-0 items-center gap-1.5">
          {form.kind === 'busy' ? (
            <LoaderCircle
              size={13}
              className="shrink-0 motion-safe:animate-spin"
              aria-hidden="true"
            />
          ) : form.kind === 'complete' ? (
            <Check size={14} className="shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
          )}
          <span className="truncate">{form.label}</span>
        </span>
      )));
  const running = view.busy || working;
  const canAdvance = view.actions.includes('next') && !exitHeld;
  const ready = canAdvance && !running;
  // Step hints name the exit by the label its button carries.
  const exitLabel = continueActionLabel(view, t);
  const [attentionDismissed, setAttentionDismissed] = useState(false);
  const attention = ready && !actionDisabled && !modalActive && !attentionDismissed;
  useEffect(() => {
    if (!attention) return;
    const timeout = window.setTimeout(() => setAttentionDismissed(true), 8_000);
    return () => window.clearTimeout(timeout);
  }, [attention]);
  useImperativeHandle(
    ref,
    () => ({
      open: () => {
        if (!hasDrawer) return;
        setOpenKey(key);
        drawer.current?.focus({ preventScroll: true });
      },
    }),
    [hasDrawer, key],
  );
  useEffect(() => {
    if (open && !modalActive) drawer.current?.focus({ preventScroll: true });
  }, [open, modalActive]);
  const hint = t(
    view.state.status === 'completed'
      ? 'pblV3.completed'
      : view.busy
        ? 'pblV3.thinking'
        : canAdvance
          ? 'pblV3.journey.ready'
          : `pblV3.journey.hints.${step}`,
    { action: exitLabel },
  );
  const close = () => {
    setOpenKey(null);
    toggle.current?.focus();
  };
  useEffect(() => {
    if (!open || modalActive) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!drawer.current?.contains(target) && !toggle.current?.contains(target)) setOpenKey(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenKey(null);
        toggle.current?.focus();
      }
    };
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [open, modalActive]);
  const copy = (
    <>
      {!fourStage && (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? 'animate-pulse bg-primary' : ready ? 'bg-primary' : 'bg-muted-foreground'}`}
        />
      )}
      <strong className="pbl-task-step min-w-0 truncate">{t(`pblV3.journey.steps.${step}`)}</strong>
      {(summary || !ready) && (
        <span
          className={`${summary ? 'order-last basis-full' : 'pbl-task-hint flex-1'} min-w-0 truncate text-muted-foreground`}
          title={hint}
        >
          {summary ?? hint}
        </span>
      )}
    </>
  );
  return (
    <section
      data-pbl-tour="task"
      className="pbl-task-dock relative shrink-0 border-t bg-background"
      aria-label={t('pblV3.journey.currentTask')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          close();
        }
      }}
    >
      {open && <div className="pbl-task-backdrop" aria-hidden="true" />}
      {open && (
        <div
          ref={drawer}
          id={id}
          tabIndex={-1}
          role="region"
          aria-label={t('pblV3.journey.taskDetails')}
          className="pbl-task-drawer absolute inset-x-3 bottom-[calc(100%+6px)] z-20 flex flex-col overflow-hidden rounded-xl border text-sm outline-none"
        >
          <header className="pbl-task-heading flex shrink-0 items-center gap-2 border-b px-3 py-2">
            <ListTodo size={16} className="text-primary" aria-hidden="true" />
            <h4 className="font-semibold">{t('pblV3.journey.taskTitle')}</h4>
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">
              M{view.state.position.milestoneIndex + 1}
              {progress.total > 0 && (
                <>
                  {' '}
                  · {progress.current}/{progress.total}
                </>
              )}
            </span>
            <button
              type="button"
              className="rounded p-1 hover:bg-muted"
              onClick={close}
              aria-label={t('pblV3.journey.closeDetails')}
            >
              <X size={16} />
            </button>
          </header>
          <div className="pbl-task-scroll grid min-h-0 content-start gap-4 overflow-y-auto p-3 leading-[1.5]">
            {activity}
            {milestone && (
              <section
                data-testid="pbl-current-milestone-summary"
                aria-label={milestone.title}
                className="pbl-milestone-summary rounded-xl border p-3"
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="pbl-milestone-caption rounded-md px-2 py-1 text-xs font-semibold">
                    {t('pblV3.journey.currentMilestone')}
                  </span>
                  <h4 className="text-[15px] font-semibold leading-snug">{milestone.title}</h4>
                </div>
                <dl className="mt-2 space-y-1.5 leading-relaxed">
                  {milestone.goal && (
                    <div>
                      <dt className="pbl-milestone-label inline font-semibold">
                        {t('pblV3.journey.milestoneGoal')}
                      </dt>
                      <dd className="ms-1 inline">{milestone.goal}</dd>
                    </div>
                  )}
                  {milestone.outcome && (
                    <div>
                      <dt className="pbl-milestone-label inline font-semibold">
                        {t('pblV3.journey.milestoneResult')}
                      </dt>
                      <dd className="ms-1 inline">{milestone.outcome}</dd>
                    </div>
                  )}
                </dl>
              </section>
            )}
            <div className="grid gap-0.5">
              <strong className="font-semibold">{t(`pblV3.journey.steps.${step}`)}</strong>
              <p className="text-xs text-muted-foreground">
                {t(`pblV3.journey.hints.${step}`, { action: exitLabel })}
              </p>
            </div>
            {children}
          </div>
        </div>
      )}
      <div
        className={`flex ${canAdvance ? 'min-h-8' : summary && !taskStatus ? 'min-h-12' : 'h-10'} items-center gap-2 px-3 ${canAdvance ? 'py-1' : 'py-2'}`}
      >
        <DismissibleDetails className="relative shrink-0 text-xs">
          <summary
            data-pbl-tour="progress"
            className="cursor-pointer list-none rounded px-1 py-1 text-muted-foreground hover:bg-muted"
            aria-label={t('pblV3.journey.milestoneSteps')}
          >
            M{view.state.position.milestoneIndex + 1}
            {progress.total > 0 && (
              <>
                {' '}
                ·{' '}
                <span>
                  {progress.current}/{progress.total}
                </span>
              </>
            )}
          </summary>
          <ol className="absolute bottom-[calc(100%+8px)] left-0 z-30 max-h-[min(20rem,50dvh)] w-max max-w-[75vw] overflow-y-auto rounded-lg border bg-popover p-2 shadow-lg">
            {progress.steps.map((item, index) => (
              <li
                key={index}
                aria-current={item.active ? 'step' : undefined}
                className={`rounded px-2 py-1.5 ${item.active ? 'font-semibold text-primary' : 'text-muted-foreground'}`}
              >
                {item.complete ? '✓' : index + 1}. {t(`pblV3.journey.steps.${item.label}`)}
              </li>
            ))}
          </ol>
        </DismissibleDetails>
        {canAdvance && !taskStatus && (
          <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{summary}</div>
        )}
        {hasDrawer ? (
          <button
            data-pbl-tour="task-trigger"
            ref={toggle}
            type="button"
            aria-expanded={open}
            aria-controls={id}
            aria-label={t('pblV3.journey.taskTitle')}
            aria-describedby={taskStatus ? `${id}-status` : undefined}
            className={`pbl-task-trigger flex min-w-0 rounded-md px-2 py-1 hover:bg-accent ${taskStatus ? 'flex-1 gap-2' : canAdvance ? 'shrink-0 gap-1.5 text-muted-foreground' : summary ? 'flex-1 flex-wrap gap-x-2 gap-y-0.5' : 'flex-1 gap-2'} items-center text-left text-xs`}
            onClick={() => setOpenKey(open ? null : key)}
          >
            {taskStatus ? (
              <>
                <span className="shrink-0 font-semibold">{t('pblV3.journey.taskTitle')}</span>
                <span
                  id={`${id}-status`}
                  data-testid="pbl-drawer-status"
                  className="min-w-0 flex-1 truncate text-end text-muted-foreground"
                >
                  {taskStatus}
                </span>
              </>
            ) : canAdvance ? (
              <>
                <ListTodo size={12} aria-hidden="true" />
                <span>{t('pblV3.journey.reviewDetails')}</span>
              </>
            ) : (
              <>
                <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-primary">
                  {t('pblV3.journey.taskTitle')}
                </span>
                {copy}
              </>
            )}
            <ChevronUp
              size={13}
              className={`shrink-0 ${canAdvance ? 'text-muted-foreground' : 'text-primary'} transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
            />
          </button>
        ) : (
          !canAdvance && (
            <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">{copy}</div>
          )
        )}
        {!canAdvance && action}
      </div>
      {canAdvance && action && (
        <div
          data-testid="pbl-advance-bar"
          data-attention={attention ? 'true' : 'false'}
          data-ready={ready && !actionDisabled ? 'true' : 'false'}
          className="pbl-advance-bar mx-3 mb-2 min-w-0 rounded-lg"
          onPointerEnter={() => setAttentionDismissed(true)}
          onFocusCapture={() => setAttentionDismissed(true)}
          onPointerDownCapture={() => setAttentionDismissed(true)}
        >
          {action}
        </div>
      )}
    </section>
  );
}
