'use client';
import { CircleAlert, LoaderCircle, RotateCcw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { LearningView } from '@/lib/pbl/v3/types';

export interface OpeningFailure {
  message: string;
  disabled: boolean;
  onRetry: () => void;
}

/** Recovery stays explicit and uses the existing retry command. */
export function TeachingRunNotice({
  run,
  openingFailure,
  disabled,
  retrying = false,
  blockedReason,
  onRetry,
  onReconnect,
}: {
  run: LearningView['roleRun'];
  openingFailure?: OpeningFailure;
  disabled: boolean;
  retrying?: boolean;
  blockedReason?: string | null;
  onRetry: () => void;
  onReconnect?: () => void;
}) {
  const { t } = useI18n();
  let title: string;
  let message: string;
  let action: { label: string; click: () => void; disabled: boolean } | undefined;
  if (openingFailure) {
    title = t('pblV3.compactActivity.openingFailed');
    message = openingFailure.message;
    action = {
      label: t('pblV3.retryOpening'),
      click: openingFailure.onRetry,
      disabled: openingFailure.disabled,
    };
  } else {
    if (!run || run.pausedByLearner || !['failed', 'cancelled', 'missing'].includes(run.status))
      return null;
    const reconnect = run.status === 'missing' ? onReconnect : undefined;
    title = t('pblV3.run.recoveryTitle');
    message = t(reconnect ? 'pblV3.run.missingOpening' : `pblV3.run.${run.failure ?? run.status}`);
    if (reconnect || run.canRetry)
      action = {
        label: t(
          retrying
            ? 'pblV3.run.retrying'
            : reconnect
              ? 'pblV3.run.reconnectOpening'
              : 'pblV3.retryResponse',
        ),
        click: reconnect ?? onRetry,
        disabled: disabled || retrying,
      };
  }
  return (
    <aside role="alert" className="pbl-recovery-notice" aria-busy={retrying}>
      <span className="pbl-recovery-icon" aria-hidden="true">
        <CircleAlert size={19} />
      </span>
      <div className="pbl-recovery-copy">
        <h4>{title}</h4>
        <p>{message}</p>
        {!openingFailure && run?.canRetry && (
          <p className="pbl-recovery-hint">{t('pblV3.run.recoveryHint')}</p>
        )}
      </div>
      {action && (
        <button
          type="button"
          className="pbl-recovery-action"
          disabled={action.disabled}
          title={
            action.disabled && blockedReason ? t(`pblV3.inputBlocked.${blockedReason}`) : undefined
          }
          onClick={action.click}
        >
          {retrying ? (
            <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
          ) : (
            <RotateCcw size={15} aria-hidden="true" />
          )}
          {action.label}
        </button>
      )}
    </aside>
  );
}
