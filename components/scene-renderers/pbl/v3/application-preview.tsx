'use client';
import { useEffect, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { LaserOverlay } from '@/components/slide-renderer/Editor/LaserOverlay';
import type { PreviewPointer } from '@/lib/pbl/v3/conversation';
import {
  AppWindow,
  ChevronRight,
  ExternalLink,
  Info,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { ApplicationPreviewController } from './use-application-preview';
import { visibleAfterBoardYields } from './target-visibility';
import { DismissibleDetails } from './dismissible-details';

export function ApplicationPreviewToggle({ preview }: { preview: ApplicationPreviewController }) {
  const { t } = useI18n();
  const { setTrigger, unavailable, open, toggle, panelId } = preview;
  return (
    <button
      ref={setTrigger}
      type="button"
      data-testid="pbl-application-open"
      disabled={unavailable && !open}
      onClick={toggle}
      aria-expanded={open}
      aria-controls={panelId}
      title={t(
        open
          ? 'pblV3.application.collapse'
          : unavailable
            ? 'pblV3.application.wait'
            : 'pblV3.application.open',
      )}
      className="inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-1.5 text-xs aria-expanded:bg-primary aria-expanded:text-primary-foreground disabled:opacity-40"
    >
      <AppWindow size={15} />
      <span>{t('pblV3.application.open')}</span>
    </button>
  );
}

type PreparationRecovery = { message?: string; disabled: boolean; retry: () => void };

export function ApplicationPreview({
  application,
  preview,
  onFrameSettled,
  onPointReady,
  preparationRecovery,
  inputPaused = false,
  pointer,
}: {
  application: NonNullable<LearningView['application']>;
  preview: ApplicationPreviewController;
  onFrameSettled?: (ready: boolean) => void;
  onPointReady?: (pointer: PreviewPointer | null) => void;
  preparationRecovery?: PreparationRecovery;
  inputPaused?: boolean;
  /** An element of the running application the role points at while speaking. */
  pointer?: PreviewPointer | null;
}) {
  return (
    <ApplicationPreviewContent
      key={preview.documentScope}
      application={application}
      preview={preview}
      onFrameSettled={onFrameSettled}
      onPointReady={onPointReady}
      preparationRecovery={preparationRecovery}
      inputPaused={inputPaused}
      pointer={pointer ?? null}
    />
  );
}

function ApplicationPreviewContent({
  application,
  preview,
  onFrameSettled,
  onPointReady,
  preparationRecovery,
  inputPaused,
  pointer,
}: {
  application: NonNullable<LearningView['application']>;
  preview: ApplicationPreviewController;
  onFrameSettled?: (ready: boolean) => void;
  onPointReady?: (pointer: PreviewPointer | null) => void;
  preparationRecovery?: PreparationRecovery;
  inputPaused: boolean;
  pointer: PreviewPointer | null;
}) {
  const { t } = useI18n();
  const { pending, observation, expired, disabled } = preview;
  const requestPending = pending || preview.frontendPending;
  const standalone = preview.standaloneFrontend;
  const mounted = !!preview.document;
  const recovery = !mounted ? preparationRecovery : undefined;
  const frame = useRef<HTMLIFrameElement | null>(null);
  const candidate = useRef<HTMLIFrameElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const lastHostFocus = useRef<HTMLElement | null>(null);
  const url = preview.document?.url;
  const [displayed, setDisplayed] = useState<{ url: string; version: number } | null>(null);
  const current = url ? { url, version: preview.frameVersion } : null;
  const currentReady =
    !!current && displayed?.url === current.url && displayed.version === current.version;
  const [readinessFailure, setReadinessFailure] = useState<{ url: string; version: number } | null>(
    null,
  );
  const readinessError =
    preview.documentFailureApplies &&
    readinessFailure?.url === url &&
    readinessFailure?.version === preview.frameVersion;
  const documentError = preview.error || (readinessError ? t('pblV3.application.unavailable') : '');
  const error = documentError || preview.applicationError;
  const recoverDocument = standalone && !!documentError;
  const showReopen =
    recoverDocument || (standalone && currentReady && !expired && !!preview.applicationError);
  const applicationAction = t(
    showReopen ? 'pblV3.application.reopen' : 'pblV3.application.restart',
  );
  function reopen() {
    if (
      recoverDocument &&
      observation?.state === 'running' &&
      !observation.sourceChanged &&
      !preview.applicationError
    )
      preview.reloadFrontend();
    else void preview.load('open', 'explicit');
  }
  const previous =
    displayed && current && (displayed.url !== current.url || displayed.version !== current.version)
      ? displayed
      : null;
  const available =
    !disabled &&
    mounted &&
    !expired &&
    !preview.updating &&
    !error &&
    !preview.applicationError &&
    !observation?.sourceChanged &&
    observation?.state === 'running' &&
    !previous &&
    currentReady;
  useLayoutEffect(() => {
    if (available && preview.open) onFrameSettled?.(true);
    else if (readinessError) onFrameSettled?.(false);
  }, [available, preview.open, readinessError, onFrameSettled]);
  const paused = standalone && currentReady && observation?.state === 'running' && preview.updating;
  const waitMessage =
    preview.blockedBy === 'assessment' || (preview.launchPaused && !preview.blockedBy)
      ? 'pblV3.application.assessing'
      : preview.blockedBy
        ? 'pblV3.application.workspaceBusy'
        : 'pblV3.application.wait';
  const updating =
    !recovery &&
    !expired &&
    !error &&
    (standalone
      ? preview.open && (!currentReady || paused)
      : mounted && (preview.updating || !!previous || !currentReady));
  // Modal presentation pauses input only. Readiness and candidate promotion
  // continue independently; closing a tour must never launch a replacement.
  const inputAvailable = available && !inputPaused;
  const { setVisibleProcessFrame, frameVersion } = preview;
  useLayoutEffect(() => {
    if (standalone || !inputAvailable || !preview.open) return;
    setVisibleProcessFrame(frameVersion);
    return () => setVisibleProcessFrame(null);
  }, [standalone, inputAvailable, preview.open, frameVersion, setVisibleProcessFrame]);
  const runId = standalone ? observation?.runId : undefined;
  const sendInput = useCallback(
    (element: HTMLIFrameElement | null) => {
      if (!element) return;
      const target = new URL(element.src);
      if (target.pathname !== '/__openmaic_preview') return;
      element.contentWindow?.postMessage(
        {
          type: 'openmaic-preview-input',
          enabled: !!inputAvailable && preview.open && element === frame.current,
          ...(runId ? { runId } : {}),
        },
        target.origin,
      );
    },
    [inputAvailable, preview.open, runId],
  );
  useLayoutEffect(() => {
    sendInput(frame.current);
    if (candidate.current !== frame.current) sendInput(candidate.current);
  }, [sendInput, url, previous?.url, preview.frameVersion]);
  useLayoutEffect(() => {
    const owner = panel.current?.closest('.pbl-workbench');
    if (!owner || !preview.open || !inputAvailable) return;
    const activity = (event: Event) => {
      const element = frame.current;
      if (!event.isTrusted || !element) return;
      const target = new URL(element.src);
      if (target.pathname !== '/__openmaic_preview') return;
      // Genuine workbench use also keeps this visible preview authorized.
      // The isolated shell validates parent+origin and coalesces renewals.
      element.contentWindow?.postMessage({ type: 'openmaic-preview-host-activity' }, target.origin);
    };
    for (const name of ['pointerdown', 'keydown', 'wheel'])
      owner.addEventListener(name, activity, { capture: true, passive: true });
    return () => {
      for (const name of ['pointerdown', 'keydown', 'wheel'])
        owner.removeEventListener(name, activity, true);
    };
  }, [preview.open, inputAvailable, url, preview.frameVersion]);
  useLayoutEffect(() => {
    // Inert/pointer rules do not evacuate an already focused nested document.
    // Move only preview-owned focus; never steal focus from the learner's editor/chat.
    if ((!inputAvailable || !preview.open) && document.activeElement === frame.current)
      panel.current?.focus({ preventScroll: true });
  }, [inputAvailable, preview.open]);
  useLayoutEffect(() => {
    let deferred: ReturnType<typeof setTimeout> | undefined;
    const remember = () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== frame.current &&
        active !== candidate.current
      )
        lastHostFocus.current = active;
    };
    const reclaim = () => {
      if (inputAvailable && preview.open) return;
      clearTimeout(deferred);
      // Nested focus() finishes after the parent blur handler/microtask. This
      // restores host focus only; the shell's document inertness blocks input.
      deferred = setTimeout(() => {
        if (!document.hasFocus() || document.visibilityState !== 'visible') return;
        const active = document.activeElement;
        if (active !== frame.current && active !== candidate.current) return;
        const prior = lastHostFocus.current;
        const target =
          prior?.isConnected &&
          !prior.closest('[inert]') &&
          !prior.matches(':disabled') &&
          prior.getClientRects().length
            ? prior
            : preview.open
              ? panel.current
              : panel.current?.closest<HTMLElement>('[data-pbl-focus-owner]');
        target?.focus({ preventScroll: true });
      }, 0);
    };
    remember();
    document.addEventListener('focusin', remember, true);
    window.addEventListener('blur', reclaim, true);
    return () => {
      clearTimeout(deferred);
      document.removeEventListener('focusin', remember, true);
      window.removeEventListener('blur', reclaim, true);
    };
  }, [inputAvailable, preview.open]);
  const retryFrontendOnce = preview.retryFrontendOnce;
  useLayoutEffect(() => {
    if (!url || currentReady) return;
    const timer = setTimeout(
      () => {
        if (!standalone || !retryFrontendOnce())
          setReadinessFailure({ url, version: preview.frameVersion });
      },
      standalone ? 15_000 : 60_000,
    );
    return () => clearTimeout(timer);
  }, [url, preview.frameVersion, currentReady, standalone, retryFrontendOnce]);
  const renew = preview.renew;
  const documentReady = preview.documentReady;
  useLayoutEffect(() => {
    if (!url) return;
    const candidateOrigin = new URL(url).origin;
    const receive = (event: MessageEvent) => {
      if (event.data?.type === 'openmaic-preview-input-request') {
        for (const element of [frame.current, candidate.current])
          if (
            element &&
            event.source === element.contentWindow &&
            event.origin === new URL(element.src).origin
          )
            sendInput(element);
      }
      if (event.source === candidate.current?.contentWindow && event.origin === candidateOrigin) {
        if (event.data?.type === 'openmaic-preview-ready') {
          setReadinessFailure(null);
          setDisplayed({ url, version: preview.frameVersion });
          documentReady(
            preview.frameVersion,
            event.data.canReconnect === true,
            event.data.expiresAt,
          );
        } else if (event.data?.type === 'openmaic-preview-error') {
          if (!standalone || !retryFrontendOnce())
            setReadinessFailure({ url, version: preview.frameVersion });
        }
      }
      if (
        currentReady &&
        event.source === frame.current?.contentWindow &&
        event.origin === candidateOrigin &&
        event.data?.type === 'openmaic-preview-activity'
      )
        renew(event.data.expiresAt, event.data.startedAt);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [
    url,
    currentReady,
    preview.frameVersion,
    renew,
    documentReady,
    sendInput,
    standalone,
    retryFrontendOnce,
  ]);
  // Where the pointed element sits, as a share of the preview box. The isolated shell
  // measures it; this page never reaches into the application's document.
  const [measurement, setMeasurement] = useState<{
    pointer: PreviewPointer;
    document: typeof displayed;
    visibleInWorkbench: boolean;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);
  const measureId = useRef(0);
  const spot =
    inputAvailable &&
    preview.open &&
    measurement &&
    measurement.pointer === pointer &&
    measurement.document === displayed
      ? measurement
      : null;
  const readyPoint = spot?.visibleInWorkbench ? spot.pointer : undefined;
  useLayoutEffect(() => {
    if (!readyPoint) return;
    onPointReady?.(readyPoint);
    return () => onPointReady?.(null);
  }, [readyPoint, onPointReady]);
  useEffect(() => {
    if (!pointer || !inputAvailable || !preview.open) return;
    const ask = (reveal: boolean) => {
      const element = frame.current;
      if (!element || new URL(element.src).pathname !== '/__openmaic_preview') return;
      element.contentWindow?.postMessage(
        {
          type: 'openmaic-preview-measure',
          ...(pointer.label ? { label: pointer.label } : { selector: pointer.selector }),
          requestId: ++measureId.current,
          reveal,
        },
        new URL(element.src).origin,
      );
    };
    const receive = (event: MessageEvent) => {
      const element = frame.current;
      if (
        !element ||
        event.source !== element.contentWindow ||
        event.origin !== new URL(element.src).origin ||
        event.data?.type !== 'openmaic-preview-rect' ||
        event.data.requestId !== measureId.current
      )
        return;
      const { rect, viewport } = event.data as {
        rect: { x: number; y: number; width: number; height: number } | null;
        viewport: { width: number; height: number };
      };
      if (!rect || !viewport) {
        setMeasurement(null);
        return;
      }
      const left = Math.max(0, rect.x);
      const top = Math.max(0, rect.y);
      const right = Math.min(viewport.width, rect.x + rect.width);
      const bottom = Math.min(viewport.height, rect.y + rect.height);
      const bounds = element.getBoundingClientRect();
      setMeasurement(
        right > left && bottom > top
          ? {
              pointer,
              document: displayed,
              visibleInWorkbench:
                bounds.width > 0 &&
                bounds.height > 0 &&
                visibleAfterBoardYields(
                  element,
                  bounds.left + ((left + right) / (2 * viewport.width)) * bounds.width,
                  bounds.top + ((top + bottom) / (2 * viewport.height)) * bounds.height,
                ),
              x: (left / viewport.width) * 100,
              y: (top / viewport.height) * 100,
              w: ((right - left) / viewport.width) * 100,
              h: ((bottom - top) / viewport.height) * 100,
            }
          : null,
      );
    };
    window.addEventListener('message', receive);
    ask(true);
    // The application scrolls and reflows on its own; keep the pointer on the element.
    const timer = setInterval(() => ask(false), 300);
    return () => {
      clearInterval(timer);
      window.removeEventListener('message', receive);
      setMeasurement(null);
    };
  }, [pointer, inputAvailable, preview.open, displayed]);
  const recoveryNotice = recovery && (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-auto p-4 text-center">
      <TriangleAlert size={20} className="shrink-0 text-amber-600" aria-hidden="true" />
      <p className="text-sm font-medium">{t('pblV3.statusDetails.environmentUnavailable')}</p>
      {recovery.message && (
        <p className="max-w-prose text-sm text-muted-foreground">{recovery.message}</p>
      )}
      <button
        type="button"
        className="rounded border px-3 py-2 text-sm hover:bg-muted disabled:opacity-40"
        disabled={recovery.disabled}
        onClick={recovery.retry}
      >
        {t('pblV3.prepare')}
      </button>
    </div>
  );
  const status = !available && !updating && (!standalone || !currentReady || expired) && (
    <div
      role="status"
      className={
        mounted && !expired
          ? 'absolute left-3 right-3 top-3 z-10 flex max-h-full flex-wrap items-center justify-center gap-2 overflow-auto rounded-lg border bg-background/95 p-3 text-center text-sm text-muted-foreground shadow-sm'
          : 'flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-auto p-4 text-center text-sm text-muted-foreground'
      }
    >
      {(requestPending || preview.updating || !!previous) && (
        <LoaderCircle size={16} className="shrink-0 animate-spin" />
      )}
      {!error && (
        <p>
          {t(
            expired
              ? requestPending
                ? 'common.loading'
                : 'pblV3.application.expired'
              : disabled || preview.launchPaused
                ? waitMessage
                : requestPending || observation?.state === 'starting'
                  ? 'pblV3.application.starting'
                  : observation?.state === 'failed'
                    ? 'pblV3.application.failed'
                    : observation
                      ? 'pblV3.application.unavailable'
                      : 'pblV3.application.ready',
          )}
        </p>
      )}
      {observation?.output && (
        <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap text-left text-xs">
          {observation.output}
        </pre>
      )}
      {!requestPending && !disabled && !preview.launchPaused && (
        <button type="button" className="rounded border px-3 py-2 text-foreground" onClick={reopen}>
          {t('pblV3.application.reopen')}
        </button>
      )}
    </div>
  );
  return (
    <section
      ref={panel}
      tabIndex={-1}
      id={preview.panelId}
      aria-label={application.title}
      aria-hidden={!preview.open}
      inert={!preview.open}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
      data-testid="pbl-application-panel"
      data-companion-pane="application"
    >
      <header
        data-companion-toolbar
        className="pbl-pane-header relative flex shrink-0 items-center gap-2 border-b px-3 text-xs"
      >
        <AppWindow size={15} className="shrink-0" />
        <h3 className="min-w-0 flex-1 truncate font-semibold">{application.title}</h3>
        <DismissibleDetails>
          <summary
            aria-label={t('pblV3.application.help')}
            title={t('pblV3.application.help')}
            className="cursor-pointer list-none rounded p-1 hover:bg-muted"
          >
            <Info size={15} />
          </summary>
          <div className="absolute left-3 right-3 top-full z-30 space-y-2 rounded border bg-popover p-3 text-popover-foreground shadow-lg">
            <p className="whitespace-pre-line">{application.description}</p>
            {!!application.choices?.length && (
              <dl className="flex items-baseline gap-2" data-testid="pbl-application-choices">
                <dt className="shrink-0 text-muted-foreground">
                  {t('pblV3.application.yourChoice')}
                </dt>
                <dd className="min-w-0 flex-1">
                  <ul className="space-y-1 break-words font-medium">
                    {application.choices.map((choice) => (
                      <li key={choice.id} title={choice.label}>
                        {choice.choice}
                      </li>
                    ))}
                  </ul>
                </dd>
              </dl>
            )}
            {standalone && observation?.output && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{observation.output}</pre>
            )}
            {standalone && available && !preview.launchPaused && (
              <button
                type="button"
                className="rounded border px-2 py-1 text-foreground hover:bg-muted"
                onClick={preview.reloadFrontend}
              >
                {t('pblV3.application.reopen')}
              </button>
            )}
          </div>
        </DismissibleDetails>
        <button
          type="button"
          disabled={requestPending || disabled || preview.launchPaused}
          className="rounded p-1 hover:bg-muted disabled:opacity-40"
          title={applicationAction}
          aria-label={applicationAction}
          onClick={showReopen ? reopen : () => void preview.load('restart')}
        >
          {requestPending ? (
            <LoaderCircle size={15} className="animate-spin" />
          ) : (
            <RefreshCw size={15} />
          )}
        </button>
        {available && (
          <button
            type="button"
            disabled={pending || (!standalone && preview.launchPaused)}
            title={t('pblV3.application.newTab')}
            aria-label={t('pblV3.application.newTab')}
            className="rounded p-1 hover:bg-muted disabled:opacity-40"
            onClick={() => void preview.openNewTab()}
          >
            <ExternalLink size={15} />
          </button>
        )}
        <button
          type="button"
          className="rounded p-1 hover:bg-muted"
          title={t('pblV3.application.collapse')}
          aria-label={t('pblV3.application.collapse')}
          onClick={preview.close}
        >
          <ChevronRight size={15} />
        </button>
      </header>
      {available && preview.dirty && (
        <p role="status" className="px-3 py-1 text-xs text-muted-foreground">
          {t('pblV3.application.unsaved')}
        </p>
      )}
      {observation?.sourceChanged && (
        <p role="status" className="px-3 py-2 text-xs text-amber-600">
          {t('pblV3.application.changed')}
        </p>
      )}
      {error && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {updating && (
        <p
          role="status"
          className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground"
        >
          <LoaderCircle size={14} className="shrink-0 animate-spin" />
          {t(
            disabled || preview.launchPaused
              ? waitMessage
              : standalone && !currentReady
                ? observation?.state === 'running'
                  ? 'common.loading'
                  : 'pblV3.application.starting'
                : 'pblV3.application.updating',
          )}
        </p>
      )}
      <div className="relative min-h-0 w-full flex-1">
        {mounted &&
          current &&
          [previous, current]
            .filter((item) => item !== null)
            .map((item) => {
              const visible = !previous || item === previous;
              return (
                <iframe
                  ref={(element) => {
                    if (visible) frame.current = element;
                    if (item === current) candidate.current = element;
                  }}
                  key={`${item.version}:${item.url}`}
                  title={visible ? application.title : t('pblV3.application.updating')}
                  src={(() => {
                    const target = new URL(item.url);
                    if (target.pathname === '/__openmaic_preview') {
                      target.searchParams.set('openmaic-input', '1');
                      if (standalone) target.searchParams.set('openmaic-renew', 'owner');
                    }
                    return target.href;
                  })()}
                  onLoad={(event) => {
                    sendInput(event.currentTarget);
                    // Real previews load an authorization shell first. Only its
                    // fenced readiness message can promote the nested app.
                    if (item === current && new URL(item.url).pathname !== '/__openmaic_preview') {
                      setDisplayed(item);
                      documentReady(item.version);
                    }
                  }}
                  sandbox="allow-scripts allow-forms allow-same-origin"
                  hidden={expired}
                  inert={!inputAvailable || !visible}
                  aria-hidden={expired || !visible}
                  referrerPolicy="no-referrer"
                  className={`absolute inset-0 h-full w-full border-0 bg-white ${!inputAvailable || !visible ? 'pointer-events-none' : ''} ${visible && (item === previous || currentReady) ? '' : 'invisible'}`}
                />
              );
            })}
        {pointer && spot && (
          <div
            className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
            data-testid={`pbl-preview-${pointer.pointer}`}
          >
            {pointer.pointer === 'spotlight' ? (
              <div
                className="absolute rounded-lg ring-2 ring-purple-400/80 transition-all duration-300"
                style={{
                  left: `calc(${spot.x}% - 6px)`,
                  top: `calc(${spot.y}% - 6px)`,
                  width: `calc(${spot.w}% + 12px)`,
                  height: `calc(${spot.h}% + 12px)`,
                  boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.45)',
                }}
              />
            ) : (
              <LaserOverlay
                geometry={{
                  ...spot,
                  centerX: spot.x + spot.w / 2,
                  centerY: spot.y + spot.h / 2,
                }}
              />
            )}
          </div>
        )}
        {recoveryNotice || status}
      </div>
    </section>
  );
}
