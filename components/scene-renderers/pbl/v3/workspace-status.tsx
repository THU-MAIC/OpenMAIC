'use client';

import {
  AlertTriangle,
  ArchiveX,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CloudOff,
  History,
  LoaderCircle,
  MessagesSquare,
  PlugZap,
  Radio,
  RotateCcw,
} from 'lucide-react';
import { useId, type ComponentProps } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { environmentNotice, environmentNoticeKeys } from '@/lib/pbl/v3/environment-status';
import type { LearningView } from '@/lib/pbl/v3/types';
import { DismissibleDetails } from './dismissible-details';
import { pendingActionKey } from './pending-action';
import { applicationRetryCheck, testHelpLabel } from './test-evaluation';
import { StatusNotice } from './status-notice';

type Notice = Pick<ComponentProps<typeof StatusNotice>, 'title' | 'icon' | 'tone' | 'action'> & {
  id: string;
  message: string;
  alert?: boolean;
};

const retryLabels: Record<string, string> = {
  begin: 'pblV3.retryOpening',
  chat: 'pblV3.statusDetails.resendMessage',
  decide: 'pblV3.statusDetails.retrySubmission',
  quiz: 'pblV3.statusDetails.retrySubmission',
  compile: 'pblV3.build',
  evaluate: 'pblV3.runTests',
  repair: 'pblV3.testResult.requestRepair',
  collect: 'pblV3.testResult.retryCollect',
  retry: 'pblV3.retryResponse',
  cancel: 'pblV3.cancel',
};

const issueTitles: Record<string, string> = {
  decide: 'pblV3.statusDetails.decisionIssue',
  quiz: 'pblV3.statusDetails.quizIssue',
  chat: 'pblV3.statusDetails.messageIssue',
};

export function WorkspaceStatus({
  view,
  error,
  pending,
  pendingAction,
  streamStatus,
  preparationFailed,
  failedCommandType,
  retryCommand,
  onPrepare,
  onCheckpoint,
}: {
  view: LearningView | null | undefined;
  error: string;
  pending: boolean;
  pendingAction: string | null;
  streamStatus: 'connecting' | 'connected' | 'retrying' | 'unavailable';
  preparationFailed: boolean;
  failedCommandType?: string;
  retryCommand?: { disabled: boolean; disabledReason?: string; onClick: () => void };
  onPrepare: () => void;
  onCheckpoint: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const notices: Notice[] = [];
  const ready = !!view?.environment?.ready;
  const showEnvironmentRecovery =
    !!view && !ready && (!view.completedFilesAvailable || !!view.application);
  // Preparation has one recovery path. Show its returned error with that environment.
  const prepareError =
    showEnvironmentRecovery && preparationFailed && failedCommandType === 'prepare' && error;
  if (error && !prepareError) {
    notices.push({
      id: 'command',
      title: t(issueTitles[failedCommandType ?? ''] ?? 'pblV3.statusDetails.operationFailed'),
      icon: failedCommandType === 'chat' ? MessagesSquare : AlertTriangle,
      tone: 'danger',
      message:
        retryCommand?.disabledReason && error !== retryCommand.disabledReason
          ? `${error}\n${retryCommand.disabledReason}`
          : error,
      alert: true,
      action: retryCommand && {
        label: t(
          failedCommandType === 'repair' && view
            ? testHelpLabel(view)
            : (retryLabels[failedCommandType ?? ''] ?? 'pblV3.statusDetails.retryOperation'),
        ),
        ...retryCommand,
      },
    });
  }
  if (view && showEnvironmentRecovery) {
    const completedApplication = view.state.status === 'completed' && !!view.application;
    const reason = environmentNotice(
      view.environment,
      pendingAction === 'prepare',
      preparationFailed,
    );
    notices.push({
      id: 'environment',
      title: t(
        preparationFailed ? 'pblV3.statusDetails.environmentUnavailable' : 'pblV3.ide.disconnected',
      ),
      icon: PlugZap,
      tone: preparationFailed ? 'danger' : 'info',
      alert: !!prepareError,
      message: [
        prepareError,
        t(
          completedApplication && !preparationFailed
            ? 'pblV3.application.restoreNotice'
            : reason === 'unavailable'
              ? 'pblV3.statusDetails.environmentFailedDetail'
              : environmentNoticeKeys[reason],
        ),
      ]
        .filter(Boolean)
        .join(' '),
      action: pending
        ? undefined
        : {
            label: t(
              preparationFailed
                ? 'pblV3.prepare'
                : completedApplication
                  ? 'pblV3.application.restore'
                  : 'pblV3.recoverWorkspace',
            ),
            disabled: view.busy,
            onClick: onPrepare,
          },
    });
  } else if (view && !ready) {
    notices.push({
      id: 'environment',
      title: t('pblV3.ide.disconnected'),
      icon: PlugZap,
      tone: 'neutral',
      message: t('pblV3.environmentNotice'),
    });
  }
  if (view?.lifecycleError && ready) {
    const explanation = view.checkpointFailure
      ? t(`pblV3.checkpointReasons.${view.checkpointFailure.reason}`)
      : '';
    notices.push({
      id: 'checkpoint',
      title: t('pblV3.statusDetails.checkpointFailed'),
      icon: CloudOff,
      tone: 'warning',
      message: [explanation, t('pblV3.statusDetails.checkpointRisk')].filter(Boolean).join(' '),
      alert: true,
      action: {
        label: t('pblV3.statusDetails.retryCheckpoint'),
        disabled: pending || view.busy || !!view.evaluation,
        onClick: onCheckpoint,
      },
    });
  }
  if (view?.archiveDiscard) {
    const lastSave = view.archiveDiscard.checkpointAt
      ? t('pblV3.lastDurableCheckpoint', {
          time: new Date(view.archiveDiscard.checkpointAt).toLocaleString(locale, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }),
        })
      : t('pblV3.noDurableCheckpoint');
    notices.push({
      id: 'archive',
      title: t('pblV3.statusDetails.archiveSkipped'),
      icon: ArchiveX,
      tone: 'warning',
      message: `${t('pblV3.checkpointSkipped')}\n${lastSave}`,
      alert: true,
    });
  }
  if (view?.recovery) {
    const recovery = t(
      view.recovery.checkpointRevision ? 'pblV3.restoredCheckpoint' : 'pblV3.restartedWorkspace',
    );
    notices.push({
      id: 'recovery',
      title: t(
        view.recovery.progressReset
          ? 'pblV3.statusDetails.progressRolledBack'
          : 'pblV3.statusDetails.workspaceRecovered',
      ),
      icon: History,
      tone: view.recovery.progressReset ? 'warning' : 'info',
      message: view.recovery.progressReset
        ? `${recovery} ${t('pblV3.restoredProgress')}`
        : recovery,
      alert: view.recovery.progressReset,
    });
  }
  const streamMessage =
    view && streamStatus !== 'connected'
      ? t(
          {
            unavailable: 'pblV3.updatesUnavailable',
            retrying: 'pblV3.reconnectingUpdates',
            connecting: 'pblV3.connectingUpdates',
          }[streamStatus],
        )
      : '';
  if (streamMessage)
    notices.push({
      id: 'stream',
      title: t('pblV3.statusDetails.liveUpdates'),
      message: streamMessage,
      icon: Radio,
      tone: streamStatus === 'unavailable' || streamStatus === 'retrying' ? 'warning' : 'info',
    });
  const working =
    pendingAction === 'repair' && view && applicationRetryCheck(view)
      ? t('pblV3.pendingActions.working')
      : pendingAction
        ? t(pendingAction === 'checkpoint' ? 'pblV3.ide.saving' : pendingActionKey(pendingAction))
        : '';
  const alerts = notices
    .filter((notice) => notice.alert)
    .map((notice) => `${notice.title} ${notice.message}`)
    .join(' ');
  const updates = [
    working,
    ...notices.filter((notice) => !notice.alert).map((notice) => notice.message),
  ]
    .filter(Boolean)
    .join(' ');
  const primary =
    notices.find((notice) => notice.action && !notice.action.disabled) ??
    notices.find((notice) => notice.action);
  const connection = t(ready ? 'pblV3.ide.connected' : 'pblV3.ide.disconnected');
  const attention = !!(alerts || primary || (view && streamStatus === 'unavailable'));
  const loading =
    !!working || (!!view && (streamStatus === 'connecting' || streamStatus === 'retrying'));
  const label = attention ? t('pblV3.attentionNeeded') : working || streamMessage || connection;
  const Icon = attention
    ? AlertTriangle
    : loading
      ? LoaderCircle
      : ready
        ? CircleCheck
        : CircleDashed;
  const icon = (
    <Icon
      aria-hidden="true"
      size={14}
      className={loading && !attention ? 'motion-safe:animate-spin' : ''}
    />
  );
  const detailsLabel = t('pblV3.workspaceStatus');
  if (!view && !error && !working) return null;

  return (
    <div
      data-testid="pbl-workspace-status"
      className="pbl-workspace-status flex h-7 items-stretch whitespace-nowrap rounded-md border bg-background text-xs"
      data-attention={attention || undefined}
    >
      {primary?.action && (
        <button
          type="button"
          className="pbl-status-direct flex min-w-0 flex-1 items-center justify-center gap-1 px-1.5 hover:bg-muted disabled:opacity-50"
          data-status-action={primary.id}
          disabled={primary.action.disabled}
          onClick={primary.action.onClick}
          aria-label={primary.action.label}
          aria-describedby={`${id}-${primary.id}`}
          title={`${primary.action.label} · ${primary.message}`}
        >
          {pending && working ? (
            <LoaderCircle
              size={13}
              className="shrink-0 motion-safe:animate-spin"
              aria-hidden="true"
            />
          ) : (
            <RotateCcw size={13} className="shrink-0" aria-hidden="true" />
          )}
          <span className="pbl-status-label truncate">
            {pending && working ? working : primary.action.label}
          </span>
        </button>
      )}
      <DismissibleDetails className={primary ? 'min-w-6 shrink-0 border-s' : 'min-w-0 flex-1'}>
        <summary
          data-pbl-tour="environment"
          aria-label={detailsLabel}
          title={`${detailsLabel} · ${alerts || updates || connection}`}
          className="flex h-full cursor-pointer list-none items-center justify-center gap-1 overflow-hidden rounded-sm px-1 hover:bg-muted focus-visible:outline-ring"
        >
          {!primary && (
            <>
              {icon}
              <span className="pbl-status-label truncate">{label}</span>
            </>
          )}
          <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
        </summary>
        <div className="pbl-notice-surface pbl-status-popover absolute z-50">
          {(ready || working) && (
            <div className="pbl-notice-summary">
              <span className="shrink-0 font-semibold">{detailsLabel}</span>
              {view && ready && (
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                  {connection}
                </span>
              )}
              {working && (
                <span className="inline-flex min-w-0 items-center gap-1" title={working}>
                  <LoaderCircle
                    size={12}
                    className="shrink-0 motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                  <span className="truncate">{working}</span>
                </span>
              )}
            </div>
          )}
          {notices.map((notice) => (
            <StatusNotice
              key={notice.id}
              id={`${id}-${notice.id}`}
              icon={notice.icon}
              title={notice.title}
              tone={notice.tone}
              action={notice.action}
            >
              {notice.message}
            </StatusNotice>
          ))}
        </div>
      </DismissibleDetails>
      <div className="sr-only">
        {alerts && <span role="alert">{alerts}</span>}
        <span
          role="status"
          data-testid={pendingAction ? 'pbl-pending-action' : undefined}
          data-action={pendingAction ?? undefined}
          aria-busy={pendingAction === 'prepare'}
        >
          {updates}
        </span>
      </div>
    </div>
  );
}
