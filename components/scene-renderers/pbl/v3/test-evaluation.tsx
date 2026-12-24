'use client';
import { CircleAlert, CheckCircle2, ListChecks, LoaderCircle, XCircle } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { LearningView } from '@/lib/pbl/v3/types';
import { singleFailedCheck } from '@/lib/pbl/v3/learner-actions';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';
import { continueActionLabel } from '@/lib/pbl/v3/presentation';

export function displayedTestResult(view: LearningView) {
  if (view.testedVersion === 'unavailable') return view.lastTestResult;
  if (view.testedVersion === 'changed') return null;
  return view.state.collected[view.state.position.milestoneId ?? '']?.tests;
}

export function applicationRetryCheck(view: LearningView) {
  if (!view.applicationEvidence || !view.actions.includes('evaluate')) return;
  const result = displayedTestResult(view);
  const check = result?.status === 'failed' && singleFailedCheck(result);
  if (check && check.id === view.applicationEvidence.caseId && check.reason === 'output')
    return check;
}

export function testHelpLabel(view: LearningView) {
  if (applicationRetryCheck(view)) return 'pblV3.testResult.requestDiagnosis';
  return view.repairAction?.type === 'retry'
    ? 'pblV3.testResult.retryRepair'
    : 'pblV3.testResult.requestRepair';
}

export function recordedTestVerdict(
  result: NonNullable<LearningView['lastTestResult']>,
  t: ReturnType<typeof useI18n>['t'],
  version: LearningView['testedVersion'],
) {
  const compileFailed = result.status === 'failed' && result.failureKind === 'compile';
  const title = t(`pblV3.testResult.${compileFailed ? 'compile' : result.status}`);
  const checks = result.publicDiagnostics?.caseResults;
  const count =
    result.status !== 'error' && !compileFailed && checks?.length
      ? t('pblV3.testResult.count', {
          passed: checks.filter((check) => check.passed).length,
          total: checks.length,
        })
      : '';
  const tone =
    result.status === 'passed' ? 'success' : result.status === 'failed' ? 'danger' : 'neutral';
  const lastRun = (text: string) =>
    version === 'unavailable' ? t('pblV3.testResult.lastRun', { result: text }) : text;
  return { title: lastRun(title), count, compact: lastRun(count || title), tone } as const;
}

/** OpenPBL's verdict + public diagnostics card, adapted to the host's tokens and i18n. */
export function TestEvaluation({
  view,
  mode,
  collectionFailed = false,
  pendingAction = null,
  beside = false,
}: {
  view: LearningView;
  mode: 'summary' | 'details';
  collectionFailed?: boolean;
  pendingAction?: string | null;
  /**
   * Shown in the card by the avatar, where the button to run or move on is right under it:
   * the hints that only say where that button is are left out.
   */
  beside?: boolean;
}) {
  const { t } = useI18n();
  const result = displayedTestResult(view);
  // A newer pending run always takes precedence over an earlier saved pass.
  const phase =
    pendingAction === 'evaluate'
      ? 'running'
      : pendingAction === 'collect'
        ? 'collecting'
        : view.evaluation
          ? collectionFailed
            ? 'unavailable'
            : ['starting', 'running'].includes(view.evaluation.state)
              ? 'running'
              : 'collecting'
          : (result?.status ??
            (view.repairingTest
              ? 'repairing'
              : view.testedVersion === 'changed'
                ? 'changed'
                : view.testedVersion === 'unavailable'
                  ? 'versionUnavailable'
                  : 'idle'));
  const active = phase === 'running' || phase === 'collecting';
  const Icon = active
    ? LoaderCircle
    : phase === 'passed'
      ? CheckCircle2
      : ['failed', 'error', 'unavailable'].includes(phase)
        ? CircleAlert
        : ListChecks;
  const color =
    phase === 'passed'
      ? 'text-emerald-700 dark:text-emerald-300'
      : phase === 'failed'
        ? 'text-red-700 dark:text-red-300'
        : ['error', 'unavailable'].includes(phase)
          ? 'text-amber-700 dark:text-amber-300'
          : 'text-muted-foreground';
  const checks = !active && !view.evaluation ? result?.publicDiagnostics?.caseResults : undefined;
  const verdict =
    result && !active && !view.evaluation
      ? recordedTestVerdict(result, t, view.testedVersion)
      : undefined;
  const building = view.evaluation?.purpose === 'compile';
  const appCheck = view.applicationEvidence && view.actions.includes('evaluate');
  const failedCheck = phase === 'failed' ? applicationRetryCheck(view) : undefined;
  const hint =
    result && view.testedVersion === 'unavailable' && !active && !view.evaluation
      ? 'versionUnavailable'
      : failedCheck
        ? 'evidenceRetry'
        : phase === 'failed' && view.repairingTest
          ? 'repairing'
          : phase === 'failed' && view.repairAction?.type === 'retry'
            ? 'repairInterrupted'
            : appCheck && (phase === 'idle' || phase === 'changed')
              ? 'evidenceRequired'
              : phase;
  const title = building ? t('pblV3.build') : (verdict?.title ?? t(`pblV3.testResult.${phase}`));
  const locations = !active && !view.evaluation ? result?.publicDiagnostics?.locations : undefined;
  const count = verdict?.count;
  if (mode === 'summary')
    return (
      <span
        role="status"
        aria-busy={active}
        data-testid="pbl-test-summary"
        data-state={phase}
        className={`inline-flex items-center gap-1.5 ${color}`}
      >
        <Icon
          size={13}
          className={active ? 'animate-spin shrink-0' : 'shrink-0'}
          aria-hidden="true"
        />
        {title}
        {count && ` · ${count}`}
      </span>
    );
  return (
    <section
      className="space-y-3 rounded-lg border border-l-2 bg-background/30 p-3"
      data-testid="pbl-test-details"
      data-state={phase}
      aria-busy={active}
    >
      <h5 className={`flex items-center gap-2 font-semibold ${color}`}>
        <Icon size={16} className={active ? 'animate-spin' : ''} aria-hidden="true" />
        {title}
        {count && <span className="font-normal">{count}</span>}
      </h5>
      {locations?.length ? (
        <ul className="space-y-2 text-xs" data-testid="pbl-test-locations">
          {locations.map((location, index) => (
            <li key={`${location.file}:${location.line}:${index}`}>
              <code className="break-all">
                {location.file}
                {location.line ? `:${location.line}` : ''}
              </code>
              {' · '}
              {t(`pblV3.testResult.diagnostics.${location.code}`)}
            </li>
          ))}
        </ul>
      ) : null}
      {checks?.length ? (
        <ul className="space-y-2">
          {checks.map((check) => (
            <li key={check.id} className="flex items-start gap-2 text-xs">
              {check.passed ? (
                <CheckCircle2 size={14} className="shrink-0 text-emerald-500" aria-hidden="true" />
              ) : (
                <XCircle size={14} className="shrink-0 text-red-500" aria-hidden="true" />
              )}
              <span className="min-w-0 break-words">
                {check.label}:{' '}
                {t(
                  check.passed
                    ? 'pblV3.testResult.casePassed'
                    : `pblV3.testResult.reasons.${check.reason ?? 'output'}`,
                )}
                {check === failedCheck && view.applicationEvidence?.hint && (
                  <span className="mt-1 block">
                    {renderedNarrationText(view.applicationEvidence.hint)}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : !active && !view.evaluation && !result?.publicDiagnostics && result?.publicFeedback ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 text-xs">
          {result.publicFeedback}
        </pre>
      ) : null}
      {!(beside && !building && ['idle', 'passed', 'unavailable'].includes(hint)) && (
        <p className="break-words text-xs text-muted-foreground">
          {t(building ? 'pblV3.editAccess.building' : `pblV3.testResult.hints.${hint}`, {
            check: failedCheck?.label ?? '',
            action: continueActionLabel(view, t),
            retry: t('pblV3.testResult.retryCollect'),
          })}
        </p>
      )}
    </section>
  );
}
