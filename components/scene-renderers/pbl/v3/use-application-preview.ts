'use client';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { PREVIEW_GRANT_TTL_MS } from '@/lib/sandbox/preview-policy';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';
import type { ApplicationObservation } from '@/lib/pbl/v3/application';
import { studyClient } from '@/lib/pbl/study-client';
import { getClientTranslation } from '@/lib/i18n';
import { useI18n } from '@/lib/hooks/use-i18n';
import { SandboxRequestError } from '@/components/sandbox/client';

// A message can bring a check forward, but cannot replace a workbench grant.
interface PreviewSchedule {
  checkBy: number;
  channel?: BroadcastChannel;
  rearm?: () => void;
  checkOrigin?: () => void;
  revoked?: boolean;
  exchangedAt?: number;
  nextAttempt?: number;
}

function suggestDeadline(schedule: PreviewSchedule, deadline: number, current?: number) {
  if (deadline >= schedule.checkBy || schedule.revoked) return;
  schedule.checkBy = deadline;
  if (deadline < (current ?? Infinity)) schedule.rearm?.();
}

interface ApplicationLaunch {
  studyId: string;
  environmentId: string;
  revision: number;
  sourceSequence?: string;
  epoch: number;
  id: string;
  action: 'open' | 'restart';
}

/** Readiness retries retain one launch receipt in both embedded and new-tab opens. */
async function waitForApplication(
  request: Omit<ApplicationLaunch, 'action'> & {
    action: ApplicationLaunch['action'] | 'status' | 'frontend';
  },
  signal: AbortSignal,
  assertCurrent: () => void = () => signal.throwIfAborted(),
  onObservation?: (result: ApplicationObservation) => void,
  retryStudyContention = false,
  observeAfterLaunch = false,
) {
  assertCurrent();
  // Busy and explicit temporary failures can retry the same request and durable
  // launch receipt. Unknown network outcomes still require explicit recovery.
  const contentionRetries = retryStudyContention ? 30 : 2;
  const observe = async (input = request) => {
    const { studyId, id, action, ...body } = input;
    // Each probe is a separate command. Only retries of the same launch
    // reuse its key, including when waiting for the first document grant.
    const command = {
      id: studyId,
      idempotencyKey: action === 'status' ? crypto.randomUUID() : id,
      body,
    };
    const invoke = {
      open: studyClient.pblApplicationOpen,
      restart: studyClient.pblApplicationRestart,
      status: studyClient.pblApplicationStatus,
      frontend: studyClient.pblApplicationFrontend,
    }[action];
    let temporaryRetries = 0;
    for (let contention = 0; ; contention++) {
      assertCurrent();
      try {
        const { result } = await invoke(command, { signal });
        if (!result) throw new Error(getClientTranslation('pblV3.application.unavailable'));
        return result;
      } catch (error) {
        if (
          (input.action === 'status' || (retryStudyContention && input.action === 'open')) &&
          error instanceof SandboxRequestError &&
          [502, 503, 504].includes(error.status) &&
          temporaryRetries < 2
        ) {
          temporaryRetries++;
          await new Promise((resolve) => setTimeout(resolve, temporaryRetries * 750));
          continue;
        }
        if (
          retryStudyContention &&
          input.action === 'status' &&
          error instanceof SandboxRequestError &&
          error.reason === 'PROGRESS_CHANGED' &&
          contention < 2
        ) {
          // The probe can cross a process stop before the next
          // learning event arrives. Re-observe; a newer view aborts this request.
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        if (!(error instanceof SandboxRequestError)) throw error;
        // A workspace owner is an explicit admission hold. Its release or a newer
        // workbench snapshot ends the wait; elapsed time is not a launch failure.
        const workspaceHeld =
          retryStudyContention &&
          (input.action === 'status' || input.action === 'open') &&
          error.reason === 'WORKSPACE_COMMAND_ACTIVE';
        if (
          !workspaceHeld &&
          (contention >= contentionRetries ||
            (error.reason !== 'ENVIRONMENT_BUSY' &&
              !(retryStudyContention && error.reason === 'STUDY_BUSY')))
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  };
  let result = await observe();
  onObservation?.(result);
  assertCurrent();
  const deadline = Date.now() + 20_000;
  const readinessRequest = observeAfterLaunch ? { ...request, action: 'status' as const } : request;
  for (
    let retry = 0;
    result.state === 'starting' &&
    retry < 20 &&
    Date.now() < deadline &&
    !(readinessRequest.action === 'status' && result.sourceChanged);
    retry++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertCurrent();
    result = await observe(readinessRequest);
    onObservation?.(result);
    assertCurrent();
  }
  return result;
}

export function useApplicationPreview(
  view: LearningView | null,
  workbench: LearningWorkbench | null,
  dirty: boolean,
  autoOpen = true,
  previewChecksum?: string,
) {
  const { t } = useI18n();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const autoLaunched = useRef<string | null>(null);
  const rejectedAutomaticLaunch = useRef<{ binding: string; sourceSequence?: string } | null>(null);
  const closedStudy = useRef<string | null>(null);
  const [pending, setPending] = useState(false);
  const [observation, setObservation] = useState<ApplicationObservation | null>(null);
  const standaloneFrontend = view?.application?.standaloneFrontend === true;
  const [frontend, setFrontend] = useState<{
    binding: string;
    previewChecksum?: string;
    runId?: string;
    canReconnect?: boolean;
    refresh?: boolean;
    grant?: ApplicationObservation['preview'];
    error?: string;
  } | null>(null);
  const [error, setError] = useState('');
  const [expiredAt, setExpiredAt] = useState<number | null>(null);
  const [refreshNeeded, setRefreshNeeded] = useState<'check' | 'explicit' | null>(null);
  // A revision alone can be checked in the background. Once a writer or a stop
  // is observed, keep input paused until the current process has been verified.
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);
  const [frameVersion, setFrameVersion] = useState(0);
  const [visibleProcessFrame, setVisibleProcessFrame] = useState<number | null>(null);
  const observedSource = useRef<string | undefined>(undefined);
  const recoveredExit = useRef<string | null>(null);
  // A dispatched launch may finish after its fetch is cancelled or fails.
  // Keep the old page visible, but do not reuse it as the restarted app's page.
  const replacementNeeded = useRef(false);
  // Request cancellation also happens on pause/status checks. Only another
  // embedded launch can supersede a candidate's process continuity evidence.
  const embeddedLaunch = useRef<number | null>(null);
  const documentLaunch = useRef<number | null>(null);
  const bootstrapGrant = useRef<ApplicationObservation['preview']>(undefined);
  const unresolvedLaunch = useRef<{
    binding: string;
    request: ApplicationLaunch;
    interruptedByWorkspace?: boolean;
  } | null>(null);
  const applicationDeclared = !!view?.application;
  const trigger = useRef<HTMLButtonElement | null>(null);
  const setTrigger = useCallback((element: HTMLButtonElement | null) => {
    trigger.current = element;
  }, []);
  const attempt = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const unavailable =
    !view ||
    !view.application ||
    !view.environment?.ready ||
    !workbench ||
    !view.environmentId ||
    workbench.environmentId !== view.environmentId;
  const runtime = workbench?.applicationRuntime;
  // A snapshot from an older host has no runtime facts. Its revision remains
  // a reason to inspect the service, never a reason to replace a document.
  const sourceSequence = runtime?.sourceSequence ?? view?.revision?.toString();
  const blockedBy = runtime
    ? runtime.blockedBy
    : view?.evaluation && !view.evaluation.isolatedSources
      ? 'assessment'
      : undefined;
  const launchPaused = runtime?.launchPaused ?? !!view?.evaluation?.isolatedSources;
  const disabled = unavailable || !!blockedBy;
  const launchPausedRef = useRef(launchPaused);
  launchPausedRef.current = launchPaused;
  const binding = `${view?.id}:${view?.environmentId}:${workbench?.environmentId}:${workbench?.epoch}`;
  const [observedBinding, setObservedBinding] = useState(binding);
  const currentBinding = observedBinding === binding;
  const requestSource = useRef<string | undefined>(undefined);
  const recordedRun = runtime?.runId;
  const recordedEnd =
    runtime?.runState && ['exited', 'failed', 'cancelled', 'timed_out'].includes(runtime.runState);
  const stoppedRunId =
    currentBinding &&
    observation?.runId &&
    ((recordedRun === observation.runId && recordedEnd) ||
      workbench?.stoppedApplicationRunIds?.includes(observation.runId))
      ? observation.runId
      : undefined;
  const lastRecordedRun = useRef({ id: recordedRun, state: runtime?.runState });
  const frontendState = frontend?.binding === binding ? frontend : null;
  const document = standaloneFrontend ? frontendState?.grant : observation?.preview;
  const previewDeadline = useRef<number | undefined>(undefined);
  previewDeadline.current = document?.expiresAt;
  const hasObservation = !!observation;
  // A timeout from an older grant cannot expire a later accepted renewal.
  const expired = !!document && expiredAt === document.expiresAt;
  const frontendUnavailable = t('pblV3.application.unavailable');
  const retriedFrontend = useRef(false);
  const [frontendAttempt, setFrontendAttempt] = useState(0);
  const refreshFrontend = useCallback(() => {
    setFrontend((current) =>
      current?.grant ? { ...current, refresh: true, error: undefined } : null,
    );
    setFrontendAttempt((attempt) => attempt + 1);
  }, []);
  const retryFrontendOnce = useCallback(() => {
    if (retriedFrontend.current || !currentBinding || !open || unavailable) return false;
    retriedFrontend.current = true;
    refreshFrontend();
    return true;
  }, [currentBinding, open, unavailable, refreshFrontend]);
  const frontendStudy = view?.id;
  const frontendEnvironment = workbench?.environmentId;
  const frontendEpoch = workbench?.epoch;
  // Issue the first grant when the app can use it. A grant renewed before its
  // first mount would keep the expired bootstrap fragment in the document URL.
  const frontendRunId = observation?.runId;
  // A compatible publication replaces only the standalone document. Keep the
  // current frame visible until its replacement loads, even with unsaved edits.
  const publicationChanged = !!frontendState && frontendState.previewChecksum !== previewChecksum;
  const replaceFrontend =
    !!frontendState?.grant &&
    (publicationChanged ||
      frontendState.refresh ||
      (!frontendState.canReconnect && frontendState.runId !== frontendRunId));
  const needsFrontend =
    standaloneFrontend &&
    currentBinding &&
    open &&
    !unavailable &&
    observation?.state === 'running' &&
    (!frontendState || publicationChanged || (replaceFrontend && !frontendState.error));
  useEffect(() => {
    if (!needsFrontend || !frontendStudy || !frontendEnvironment || frontendEpoch === undefined)
      return;
    const abort = new AbortController();
    void waitForApplication(
      {
        studyId: frontendStudy,
        environmentId: frontendEnvironment,
        epoch: frontendEpoch,
        revision: 0,
        id: crypto.randomUUID(),
        action: 'frontend',
      },
      abort.signal,
    )
      .then((result) => {
        if (!result.preview) throw new Error(frontendUnavailable);
        if (!abort.signal.aborted) {
          setFrontend({ binding, previewChecksum, runId: frontendRunId, grant: result.preview });
          if (replaceFrontend) setFrameVersion((value) => value + 1);
        }
      })
      .catch((error: Error) => {
        if (abort.signal.aborted) return;
        const retryable =
          !(error instanceof SandboxRequestError) || error.status >= 500 || error.status === 429;
        if (!retryable || !retryFrontendOnce())
          setFrontend((current) => ({
            ...current,
            binding,
            previewChecksum,
            error: error.message,
          }));
      });
    return () => abort.abort();
  }, [
    needsFrontend,
    frontendStudy,
    frontendEnvironment,
    frontendEpoch,
    binding,
    frontendUnavailable,
    frontendRunId,
    replaceFrontend,
    frontendAttempt,
    previewChecksum,
    retryFrontendOnce,
  ]);
  useEffect(() => {
    ++attempt.current;
    controller.current?.abort();
    setObservedBinding(binding);
    setOpen(autoOpen && applicationDeclared && closedStudy.current !== view?.id);
    setPending(false);
    setObservation(null);
    setFrontend(null);
    retriedFrontend.current = false;
    setError('');
    setExpiredAt(null);
    setRefreshNeeded(null);
    setAwaitingConfirmation(false);
    observedSource.current = undefined;
    recoveredExit.current = null;
    replacementNeeded.current = false;
    embeddedLaunch.current = null;
    documentLaunch.current = null;
    unresolvedLaunch.current = null;
    rejectedAutomaticLaunch.current = null;
  }, [binding, autoOpen, applicationDeclared, view?.id]);
  useEffect(
    () => () => {
      ++attempt.current;
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!disabled) return;
    recoveredExit.current = null;
    // Suspend input during work, but keep the last rendered document visible.
    // Only a revoked/unavailable environment discards it.
    ++attempt.current;
    controller.current?.abort();
    setPending(false);
    setError('');
    if (unavailable) {
      setFrontend(null);
      autoLaunched.current = null;
      setObservation(null);
      setRefreshNeeded(null);
      setAwaitingConfirmation(false);
      replacementNeeded.current = false;
      embeddedLaunch.current = null;
      documentLaunch.current = null;
      // An unavailable observation can be transient within the same binding.
      // Retain a dispatched receipt for reconciliation after readiness returns;
      // the binding reset above discards it when the environment really changes.
    } else {
      if (unresolvedLaunch.current) unresolvedLaunch.current.interruptedByWorkspace = true;
      setAwaitingConfirmation(true);
      setRefreshNeeded((intent) => intent ?? 'check');
    }
  }, [disabled, unavailable]);
  useLayoutEffect(() => {
    const prior = lastRecordedRun.current;
    const changedRun = recordedRun !== prior.id;
    const state = runtime?.runState;
    const probeUncertain =
      !!recordedRun && prior.state !== state && (state === 'unknown' || prior.state === 'unknown');
    lastRecordedRun.current = { id: recordedRun, state };
    if (!currentBinding || unavailable) return;
    const obsoleteRequest =
      runtime?.sourceSequence !== undefined &&
      ((controller.current && requestSource.current !== runtime.sourceSequence) ||
        (unresolvedLaunch.current &&
          unresolvedLaunch.current.request.sourceSequence !== runtime.sourceSequence));
    if (!hasObservation && !obsoleteRequest) return;
    const replaced = changedRun && recordedRun && recordedRun !== observation?.runId;
    if (!stoppedRunId && !replaced && !probeUncertain && observedSource.current === sourceSequence)
      return;
    ++attempt.current;
    controller.current?.abort();
    setPending(false);
    setError('');
    if (stoppedRunId || replaced) setAwaitingConfirmation(true);
    setRefreshNeeded((intent) => intent ?? 'check');
  }, [
    sourceSequence,
    recordedRun,
    runtime?.sourceSequence,
    runtime?.runState,
    stoppedRunId,
    hasObservation,
    currentBinding,
    unavailable,
    observation?.runId,
  ]);
  useEffect(() => {
    if (!document) return;
    const deadline = document.expiresAt;
    const timer = setTimeout(() => setExpiredAt(deadline), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [document]);
  const renewalRun =
    visibleProcessFrame === frameVersion &&
    !launchPaused &&
    !refreshNeeded &&
    recordedRun === observation?.runId &&
    runtime?.runState === 'running' &&
    runtime.sourceSequence === observedSource.current
      ? observation?.runId
      : undefined;
  const renewalSource = renewalRun ? runtime?.sourceSequence : undefined;
  const renewableDocument = standaloneFrontend || renewalRun ? document : undefined;
  const documentUrl = renewableDocument?.url;
  const documentDeadline = renewableDocument?.expiresAt;
  const url = document?.url;
  const scheduleRef = useRef<PreviewSchedule>({ checkBy: Infinity });
  const connection = useRef({ connected: false, lost: false, restored: false });
  /** Told by the page's event stream. A server that was away may serve previews elsewhere. */
  const observeConnection = useCallback((connected: boolean) => {
    const state = connection.current;
    if (state.connected && !connected) state.lost = true;
    state.connected = connected;
    if (!connected || !state.lost) return;
    state.lost = false;
    state.restored = true;
    scheduleRef.current.checkOrigin?.();
  }, []);
  useLayoutEffect(() => {
    const schedule: PreviewSchedule = { checkBy: Infinity };
    scheduleRef.current = schedule;
    if (!url || unavailable || !window.BroadcastChannel) return;
    // Embedded tabs share a partitioned cookie per preview origin. Never share
    // the URL fragment or use a peer's deadline to grant or extend access.
    const channel = new BroadcastChannel('preview:' + new URL(url).origin);
    schedule.channel = channel;
    channel.onmessage = ({ data }) => {
      if (Number.isSafeInteger(data) && data > 0)
        suggestDeadline(schedule, data, previewDeadline.current);
    };
    return () => channel.close();
  }, [binding, frameVersion, url, unavailable]);
  useEffect(() => {
    if (
      !open ||
      unavailable ||
      !documentUrl ||
      documentDeadline === undefined ||
      !frontendStudy ||
      !frontendEnvironment ||
      frontendEpoch === undefined
    )
      return;
    const abort = new AbortController();
    const hostDocument = window.document;
    const plan = scheduleRef.current;
    const link = connection.current;
    plan.nextAttempt ??= renewalRun ? 0 : Date.now() + 15_000;
    const checkBy = () => Math.min(documentDeadline, plan.checkBy);
    const renewAt = () => checkBy() - 60_000;
    let timer: ReturnType<typeof setTimeout>;
    let renewing = false;
    let answersRestore = false;
    // Leave time for another exchange on a short lease. Keep a floor for
    // repeated identical caps and the existing backoff on an expired page.
    const retryDelay = () => {
      const remaining = checkBy() - Date.now();
      if (remaining <= 0) return 15_000;
      const reserve = Math.min(5_000, Math.ceil(remaining / 2));
      return Math.min(15_000, Math.max(1_000, remaining - reserve));
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void refreshGrant(), delay);
    };
    // A passive refresh never brings an expired or superseded process page back.
    const stale = () =>
      abort.signal.aborted ||
      plan !== scheduleRef.current ||
      plan.revoked ||
      (renewalRun !== undefined &&
        (hostDocument.visibilityState === 'hidden' ||
          previewDeadline.current !== documentDeadline ||
          documentDeadline <= Date.now() ||
          replacementNeeded.current));
    const refreshGrant = async (onlyIfMoved = false) => {
      if (stale() || renewing || hostDocument.visibilityState === 'hidden') return;
      renewing = true;
      answersRestore = link.restored;
      link.restored = false;
      let moved = false;
      try {
        const command = { id: frontendStudy, idempotencyKey: crypto.randomUUID() };
        const body = { environmentId: frontendEnvironment, epoch: frontendEpoch, revision: 0 };
        const options = { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) };
        const { result } =
          renewalRun && renewalSource !== undefined
            ? await studyClient.pblApplicationRenew(
                { ...command, body: { ...body, runId: renewalRun, sourceSequence: renewalSource } },
                options,
              )
            : await studyClient.pblApplicationFrontend({ ...command, body }, options);
        if (!result) throw new Error(getClientTranslation('pblV3.application.unavailable'));
        if (
          stale() ||
          (renewalRun &&
            (result.runId !== renewalRun || result.state !== 'running' || result.sourceChanged))
        )
          return;
        const grant = result.preview;
        if (!grant) throw new Error('Preview authorization unavailable');
        const fresh = new URL(grant.url);
        if (fresh.origin !== new URL(documentUrl).origin) {
          // The server that serves previews came back on another port. Nothing answers
          // at the old address, so the page is loaded again from the new one.
          moved = true;
          setExpiredAt(null);
          if (renewalRun) {
            replacementNeeded.current = true;
            bootstrapGrant.current = grant;
            setObservation((current) => current && { ...current, preview: grant });
          } else setFrontend((current) => current && { ...current, grant });
          setFrameVersion((value) => value + 1);
          return;
        }
        if (onlyIfMoved) return;
        const response = await fetch(new URL('/__openmaic_renew', fresh.origin), {
          method: 'POST',
          credentials: 'include',
          body: fresh.hash.slice(1),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
        });
        if (stale()) return;
        if (response.status === 403) {
          plan.revoked = true;
          setExpiredAt(documentDeadline);
          return;
        }
        if (!response.ok) throw new Error('Preview authorization unavailable');
        // The exchange supersedes earlier hints. Keep any that arrive while
        // decoding the response, including changes made by another tab.
        plan.exchangedAt = Date.now();
        plan.checkBy = Infinity;
        const { expiresAt } = await response.json();
        if (stale()) return;
        if (
          !Number.isSafeInteger(expiresAt) ||
          expiresAt <= Date.now() ||
          expiresAt > grant.expiresAt
        )
          throw new Error('Invalid preview authorization');
        plan.nextAttempt = Date.now() + 15_000;
        plan.channel?.postMessage(expiresAt);
        // The existing iframe URL remains the document identity. Only its
        // cookie and deadline are replaced.
        if (renewalRun) {
          setObservation((current) =>
            current?.runId === renewalRun &&
            current.preview?.url === documentUrl &&
            current.preview.expiresAt === documentDeadline
              ? { ...current, preview: { ...current.preview, expiresAt } }
              : current,
          );
        } else {
          setFrontend((current) =>
            current?.binding === binding &&
            current.grant?.url === documentUrl &&
            current.grant.expiresAt === documentDeadline
              ? { ...current, grant: { ...current.grant, expiresAt } }
              : current,
          );
        }
        if (expiresAt === documentDeadline) schedule(retryDelay());
      } catch (error) {
        // A check leaves every failure to the renewal that is due anyway.
        if (stale() || onlyIfMoved) return;
        if (error instanceof SandboxRequestError) {
          if (
            [401, 403].includes(error.status) ||
            ['ENVIRONMENT_UNAVAILABLE', 'ENVIRONMENT_CHANGED', 'WORKSPACE_STOPPED'].includes(
              error.reason ?? '',
            )
          ) {
            plan.revoked = true;
            setExpiredAt(documentDeadline);
            return;
          }
          if (renewalRun && error.status >= 400 && error.status < 500 && error.status !== 429)
            return;
        }
        // A failed early check must not cancel renewal of the original grant.
        if (Date.now() < documentDeadline) schedule(retryDelay());
      } finally {
        renewing = false;
        if (!abort.signal.aborted && !moved) {
          // A renewal that came due during the check was skipped.
          if (onlyIfMoved) plan.rearm?.();
          if (link.restored) void refreshGrant(true);
        }
      }
    };
    const onVisible = () => {
      if (hostDocument.visibilityState === 'visible' && Date.now() >= renewAt())
        void refreshGrant();
    };
    // A newly uncovered process page may have less than one retry interval left.
    // Keep short cookie deadlines from immediately scheduling another successful renewal.
    plan.rearm = () => {
      if (renewing || plan.revoked) return;
      const now = Date.now();
      const cooldown = Math.min((plan.nextAttempt ?? 0) - now, retryDelay());
      schedule(Math.max(0, cooldown, renewAt() - now));
    };
    plan.rearm();
    plan.checkOrigin = () => void refreshGrant(true);
    // The connection can be back before the page may ask.
    if (link.restored) plan.checkOrigin();
    hostDocument.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      plan.rearm = undefined;
      plan.checkOrigin = undefined;
      if (renewing && answersRestore) link.restored = true;
      abort.abort();
      clearTimeout(timer);
      hostDocument.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [
    open,
    unavailable,
    documentUrl,
    frameVersion,
    documentDeadline,
    renewalRun,
    renewalSource,
    frontendStudy,
    frontendEnvironment,
    frontendEpoch,
    binding,
  ]);

  const load = useCallback(
    async (action: 'open' | 'restart', recovery?: 'automatic' | 'explicit') => {
      if (!currentBinding || disabled || launchPaused || !view || !workbench) return;
      if (recovery !== 'automatic') recoveredExit.current = null;
      if (standaloneFrontend && recovery === 'explicit' && (expired || frontendState?.error))
        refreshFrontend();
      const expiredRecovery = () =>
        recovery === 'automatic' &&
        previewDeadline.current !== undefined &&
        previewDeadline.current <= Date.now();
      if (expiredRecovery()) return;
      const serial = ++attempt.current;
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      requestSource.current = runtime?.sourceSequence;
      setOpen(true);
      const checking = !!recovery && hasObservation && !expired;
      // Starting a read-only check does not itself invalidate the displayed page.
      setPending(!checking);
      setError('');
      setRefreshNeeded(null);
      const original = unresolvedLaunch.current;
      const resumable =
        original &&
        original.binding === binding &&
        (original.request.sourceSequence !== undefined
          ? original.request.sourceSequence === runtime?.sourceSequence
          : original.request.revision === view.revision) &&
        (action === 'open' || original.request.action === action)
          ? original
          : null;
      // An exact receipt belongs to a workspace version and environment.
      // Never replay stale input or change the payload attached to a request ID.
      if (original && !resumable) unresolvedLaunch.current = null;
      const request: ApplicationLaunch = resumable
        ? { ...resumable.request }
        : {
            studyId: view.id,
            environmentId: workbench.environmentId,
            revision: view.revision,
            sourceSequence: runtime?.sourceSequence,
            epoch: workbench.epoch,
            id: crypto.randomUUID(),
            action,
          };
      const assertCurrent = () => {
        if (serial !== attempt.current) abort.abort();
        if (serial === attempt.current && expiredRecovery()) {
          setExpiredAt(previewDeadline.current!);
          setRefreshNeeded('check');
          abort.abort();
        }
        abort.signal.throwIfAborted();
      };
      try {
        let retainVerifiedRun = false;
        if (!resumable && recovery && hasObservation) {
          const canKeepDocument = (result: ApplicationObservation) =>
            (!stoppedRunId || result.runId !== stoppedRunId) &&
            (standaloneFrontend || (!!result.runId && result.runId === observation?.runId));
          const status = await waitForApplication(
            { ...request, action: 'status' },
            abort.signal,
            assertCurrent,
            (result) => {
              if (serial !== attempt.current) return;
              if (result.state !== 'running' || result.sourceChanged || !canKeepDocument(result))
                setAwaitingConfirmation(true);
              if (result.sourceChanged)
                setObservation((current) => current && { ...current, sourceChanged: true });
            },
            true,
          );
          if (serial !== attempt.current) return;
          // A healthy launch can still be loading its first document when a
          // teaching revision arrives. Let the current candidate finish unless
          // another launch superseded it or the learner explicitly requests recovery.
          const candidateStillLoading =
            recovery === 'automatic' &&
            documentLaunch.current !== null &&
            documentLaunch.current === embeddedLaunch.current;
          if (
            (status.state === 'running' || status.state === 'starting') &&
            !status.sourceChanged &&
            canKeepDocument(status) &&
            (standaloneFrontend ||
              ((!replacementNeeded.current || candidateStillLoading) &&
                previewDeadline.current! > Date.now()))
          ) {
            observedSource.current = sourceSequence;
            setObservation((current) => ({ ...status, preview: current?.preview }));
            setAwaitingConfirmation(false);
            if (standaloneFrontend && status.state === 'starting')
              setError(t('pblV3.application.unavailable'));
            return;
          }
          if (status.state === 'unknown' && recovery === 'automatic') {
            // An inconclusive remote observation does not authorize replacing a process.
            observedSource.current = sourceSequence;
            setError(t('pblV3.application.unavailable'));
            return;
          }
          retainVerifiedRun =
            !!runtime &&
            status.state === 'running' &&
            !!status.sourceChanged &&
            canKeepDocument(status) &&
            !replacementNeeded.current &&
            !expired;
          if (recovery === 'automatic' && observedSource.current === sourceSequence) {
            // A replacement that exits at the same saved version must not
            // restart forever. A workspace hold or explicit reopen resets it.
            const repeatExit =
              status.state === 'stopped' && recoveredExit.current === sourceSequence;
            if (status.state === 'failed' || repeatExit) {
              setObservation((current) => ({ ...status, preview: current?.preview }));
              setError(t('pblV3.application.failed'));
              return;
            }
            if (status.state === 'stopped') recoveredExit.current = sourceSequence ?? null;
          }
          if (launchPausedRef.current) {
            setRefreshNeeded(recovery === 'explicit' && expired ? 'explicit' : 'check');
            return;
          }
          // Hosts without the runtime snapshot used separate open/restart
          // operations. A current host reconciles the saved version on open.
          if (!runtime && status.sourceChanged) request.action = 'restart';
        }
        setPending(true);
        setAwaitingConfirmation(true);
        if (!standaloneFrontend) {
          // Only process-served pages need a replacement document after launch.
          replacementNeeded.current = true;
          embeddedLaunch.current = serial;
        }
        const dispatch = (
          launch: { binding: string; request: ApplicationLaunch },
          recover = recovery === 'automatic',
        ) => {
          assertCurrent();
          unresolvedLaunch.current = launch;
          return waitForApplication(
            launch.request,
            abort.signal,
            assertCurrent,
            () => {
              // Even a late response acknowledges this exact launch, not a newer one.
              if (unresolvedLaunch.current === launch) unresolvedLaunch.current = null;
            },
            recover || (standaloneFrontend && launch.request.action === 'open'),
            standaloneFrontend,
          );
        };
        let result = await dispatch(resumable ?? { binding, request });
        // A matching cancellation settles this open, whether it arrives directly or
        // on receipt replay. Admission on the fresh open fences active workspace work.
        // Older hosts need the interrupted workbench snapshot to identify the run.
        const recorded = lastRecordedRun.current;
        const cancelledRunId =
          result.commandState === 'cancelled'
            ? (result.cancelledRunId ??
              (resumable?.interruptedByWorkspace && recorded.state === 'cancelled'
                ? recorded.id
                : undefined))
            : undefined;
        if (
          request.action === 'open' &&
          request.sourceSequence !== undefined &&
          result.state === 'stopped' &&
          cancelledRunId === request.id
        ) {
          if (launchPausedRef.current) {
            setRefreshNeeded('check');
            return;
          }
          result = await dispatch(
            { binding, request: { ...request, id: crypto.randomUUID() } },
            true,
          );
        }
        const recordedAtProbe = lastRecordedRun.current.id;
        if (
          result.state === 'running' &&
          ((recordedAtProbe &&
            recordedAtProbe !== observation?.runId &&
            recordedAtProbe !== result.runId) ||
            (!standaloneFrontend && result.preview && !result.runId))
        ) {
          // An open may legitimately start a run newer than the workbench snapshot.
          // Older hosts also issue port grants without reporting the run until status.
          // Observe the service before mounting a document in either case.
          const status = await waitForApplication(
            { ...request, action: 'status' },
            abort.signal,
            assertCurrent,
            undefined,
            true,
          );
          if (status.state !== 'running' || !status.runId)
            throw new Error(
              t(
                status.state === 'failed'
                  ? 'pblV3.application.failed'
                  : 'pblV3.application.unavailable',
              ),
            );
          const recordedAfterProbe = lastRecordedRun.current.id;
          const currentRun =
            recordedAfterProbe && recordedAfterProbe !== recordedAtProbe
              ? recordedAfterProbe
              : status.runId;
          if (currentRun !== status.runId || (result.runId && result.runId !== currentRun)) {
            // The first grant belongs to another process. Obtain one for the
            // confirmed replacement without replaying a restart or the obsolete receipt.
            result = await dispatch({
              binding,
              request: { ...request, id: crypto.randomUUID(), action: 'open' },
            });
            const latest = lastRecordedRun.current.id;
            const expected = latest && latest !== recordedAfterProbe ? latest : currentRun;
            if (result.state === 'running' && result.runId !== expected)
              throw new Error(t('pblV3.application.unavailable'));
          } else if (status.sourceChanged && !hasObservation) {
            // The legacy grant names a port that still serves older sources.
            // Use the ordinary source-change recovery even without another revision.
            observedSource.current = sourceSequence;
            setObservation({ ...status, preview: undefined });
            setRefreshNeeded('check');
            return;
          } else {
            result = { ...status, preview: result.preview };
          }
        }
        if (serial === attempt.current) {
          observedSource.current = sourceSequence;
          setAwaitingConfirmation(false);
          if (standaloneFrontend && result.state === 'running') {
            setObservation(result);
          } else if (
            retainVerifiedRun &&
            result.runId === observation?.runId &&
            result.state === 'running' &&
            !result.sourceChanged &&
            (previewDeadline.current ?? 0) > Date.now()
          ) {
            // A later save may have restored the running source before the
            // server admitted open. Preserve its established page and grant.
            embeddedLaunch.current = documentLaunch.current;
            replacementNeeded.current = false;
            setObservation((current) => ({ ...result, preview: current?.preview }));
          } else if (result.preview) {
            documentLaunch.current = serial;
            bootstrapGrant.current = result.preview;
            setExpiredAt(null);
            setObservation(result);
            setFrameVersion((value) => value + 1);
          } else {
            setObservation((current) =>
              current?.preview ? { ...result, preview: current.preview } : result,
            );
            setError(
              t(
                result.state === 'failed'
                  ? 'pblV3.application.failed'
                  : 'pblV3.application.unavailable',
              ),
            );
          }
        }
      } catch (e) {
        if (serial === attempt.current && !abort.signal.aborted) {
          if (
            e instanceof SandboxRequestError &&
            e.reason === 'PROGRESS_CHANGED' &&
            !resumable &&
            !recovery &&
            action === 'open' &&
            !observation?.preview &&
            autoLaunched.current === binding
          ) {
            // Admission rejected this fresh request before dispatch. A newer
            // source observation may retry; unknown outcomes must not do so.
            rejectedAutomaticLaunch.current = { binding, sourceSequence };
            if (unresolvedLaunch.current?.request.id === request.id)
              unresolvedLaunch.current = null;
          }
          setError((e as Error).message);
        }
      } finally {
        if (serial === attempt.current) {
          controller.current = null;
          setPending(false);
        }
      }
    },
    [
      currentBinding,
      disabled,
      launchPaused,
      view,
      workbench,
      observation,
      t,
      binding,
      sourceSequence,
      runtime,
      expired,
      standaloneFrontend,
      frontendState?.error,
      refreshFrontend,
      hasObservation,
      stoppedRunId,
    ],
  );
  useEffect(() => {
    const rejected = rejectedAutomaticLaunch.current;
    if (
      currentBinding &&
      rejected?.binding === binding &&
      sourceSequence !== rejected.sourceSequence
    ) {
      rejectedAutomaticLaunch.current = null;
      autoLaunched.current = null;
      setError('');
    }
  }, [currentBinding, binding, sourceSequence, error]);
  useEffect(() => {
    if (
      !autoOpen ||
      !currentBinding ||
      disabled ||
      launchPaused ||
      !view?.application ||
      closedStudy.current === view.id ||
      autoLaunched.current === binding ||
      refreshNeeded ||
      pending ||
      observation ||
      error
    )
      return;
    // Let effect cleanup cancel an undispatched automatic launch (including
    // StrictMode's setup/cleanup probe), rather than leaving a consumed attempt.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      autoLaunched.current = binding;
      void load('open');
    });
    return () => {
      cancelled = true;
    };
  }, [
    autoOpen,
    refreshNeeded,
    currentBinding,
    disabled,
    launchPaused,
    view,
    binding,
    pending,
    observation,
    error,
    load,
  ]);
  useEffect(() => {
    if (
      currentBinding &&
      open &&
      refreshNeeded &&
      !launchPaused &&
      !disabled &&
      !pending &&
      (refreshNeeded === 'explicit' || (!expired && (!document || document.expiresAt > Date.now())))
    )
      void load('open', refreshNeeded === 'explicit' ? 'explicit' : 'automatic');
  }, [
    currentBinding,
    open,
    refreshNeeded,
    launchPaused,
    disabled,
    pending,
    expired,
    document,
    load,
  ]);
  const renew = useCallback(
    (expiresAt: number, startedAt?: number) => {
      const plan = scheduleRef.current;
      if (
        !currentBinding ||
        unavailable ||
        plan.revoked ||
        !url ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + PREVIEW_GRANT_TTL_MS
      )
        return;
      if (!standaloneFrontend) plan.channel?.postMessage(expiresAt);
      // Only input started after the last owner exchange can extend its
      // process page. Overlapping or unmarked notices may still wake it early.
      const followsExchange =
        plan.exchangedAt === undefined ||
        (typeof startedAt === 'number' && startedAt > plan.exchangedAt && startedAt <= Date.now());
      if (standaloneFrontend || !followsExchange || expiresAt <= (previewDeadline.current ?? 0)) {
        suggestDeadline(plan, expiresAt, previewDeadline.current);
        return;
      }
      setObservation((current) =>
        current?.runId === frontendRunId &&
        current?.preview?.url === url &&
        expiresAt > current.preview.expiresAt
          ? { ...current, preview: { ...current.preview, expiresAt } }
          : current,
      );
    },
    [currentBinding, unavailable, url, frontendRunId, standaloneFrontend],
  );
  const documentReady = useCallback(
    (version: number, canReconnect = false, expiresAt?: number) => {
      if (version !== frameVersion) return;
      if (expiresAt && Number.isSafeInteger(expiresAt))
        scheduleRef.current.channel?.postMessage(expiresAt);
      if (standaloneFrontend && canReconnect)
        setFrontend((current) =>
          current?.grant && !current.canReconnect ? { ...current, canReconnect: true } : current,
        );
      if (
        replacementNeeded.current &&
        documentLaunch.current !== null &&
        documentLaunch.current === embeddedLaunch.current
      ) {
        replacementNeeded.current = false;
        const original = bootstrapGrant.current;
        bootstrapGrant.current = undefined;
        // The Runtime may have capped the first cookie to the remaining cloud
        // lease. A later ready message must not shorten a renewed document.
        if (typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > 0)
          setObservation((current) =>
            original && current?.preview === original && expiresAt < original.expiresAt
              ? { ...current, preview: { ...current.preview, expiresAt } }
              : current,
          );
      }
    },
    [frameVersion, standaloneFrontend],
  );
  async function openNewTab() {
    if (
      !currentBinding ||
      disabled ||
      (!standaloneFrontend && launchPaused) ||
      pending ||
      !view ||
      !workbench
    )
      return;
    // A renewed iframe cookie belongs to its embedding partition. Obtain a fresh
    // owner-authorized ticket for the separate tab without reloading this iframe.
    const tab = window.open('about:blank', '_blank');
    if (!tab) return;
    tab.opener = null;
    const referrer = tab.document.createElement('meta');
    referrer.name = 'referrer';
    referrer.content = 'no-referrer';
    tab.document.head.append(referrer);
    const serial = ++attempt.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    requestSource.current = runtime?.sourceSequence;
    setPending(true);
    setError('');
    try {
      const result = await waitForApplication(
        {
          studyId: view.id,
          environmentId: workbench.environmentId,
          revision: view.revision,
          sourceSequence: runtime?.sourceSequence,
          epoch: workbench.epoch,
          id: crypto.randomUUID(),
          action: standaloneFrontend ? 'frontend' : 'open',
        },
        abort.signal,
      );
      if (serial !== attempt.current) tab.close();
      else if (!result.preview) {
        tab.close();
        setError(t('pblV3.application.unavailable'));
      } else {
        if (!standaloneFrontend && (!result.runId || result.runId !== observation?.runId)) {
          setAwaitingConfirmation(true);
          setRefreshNeeded('check');
        }
        tab.location.replace(result.preview.url);
      }
    } catch (e) {
      tab.close();
      if (serial === attempt.current && !abort.signal.aborted) setError((e as Error).message);
    } finally {
      if (serial === attempt.current) {
        controller.current = null;
        setPending(false);
      }
    }
  }
  function close() {
    closedStudy.current = view?.id ?? null;
    if (pending || (controller.current && !controller.current.signal.aborted)) {
      ++attempt.current;
      controller.current?.abort();
      setPending(false);
      setRefreshNeeded('check');
    }
    setOpen(false);
    trigger.current?.focus();
  }
  function toggle() {
    if (open) close();
    else if (!unavailable) {
      closedStudy.current = null;
      setOpen(true);
      const needsGrant = !document || expired || document.expiresAt <= Date.now();
      if (disabled || launchPaused) {
        if (needsGrant || refreshNeeded || replacementNeeded.current)
          setRefreshNeeded(needsGrant ? 'explicit' : 'check');
        return;
      }
      if (
        needsGrant ||
        (standaloneFrontend && observation?.state !== 'running') ||
        refreshNeeded ||
        replacementNeeded.current
      ) {
        void load('open', refreshNeeded || standaloneFrontend ? 'explicit' : undefined);
      }
    }
  }
  return {
    panelId,
    open: open && currentBinding,
    pending,
    observation: currentBinding && !unavailable ? observation : null,
    document: currentBinding && !unavailable ? document : undefined,
    // A process page stays mounted while its replacement is being obtained.
    // A failure from that retained iframe belongs to the launch that issued it.
    documentFailureApplies:
      standaloneFrontend ||
      (!awaitingConfirmation && !stoppedRunId && documentLaunch.current === embeddedLaunch.current),
    standaloneFrontend,
    frontendPending: needsFrontend,
    reloadFrontend: () => {
      retriedFrontend.current = false;
      refreshFrontend();
    },
    retryFrontendOnce,
    error: standaloneFrontend ? frontendState?.error : error,
    applicationError: standaloneFrontend ? error : undefined,
    expired,
    disabled,
    unavailable,
    blockedBy,
    launchPaused,
    dirty,
    updating:
      disabled || pending || needsFrontend || (!error && (awaitingConfirmation || !!stoppedRunId)),
    frameVersion,
    documentReady,
    setVisibleProcessFrame,
    documentScope: `${binding}:${unavailable}`,
    setTrigger,
    close,
    toggle,
    load,
    renew,
    observeConnection,
    openNewTab,
  };
}

export type ApplicationPreviewController = ReturnType<typeof useApplicationPreview>;
