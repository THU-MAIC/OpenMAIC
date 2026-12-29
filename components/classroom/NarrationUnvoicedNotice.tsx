'use client';

import { useMemo, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCourseIssues } from '@/lib/edit/use-course-issues';
import { useAgentFix } from '@/lib/workbench/agent-fix-handoff';

export interface NarrationUnvoicedNoticeGate {
  readonly isPresenting: boolean;
  readonly courseId: string | undefined;
  /** True only when stage-meta positively confirmed `ownership === 'owner'`. */
  readonly ownershipConfirmed: boolean;
  readonly readOnly: boolean;
  readonly sceneCount: number;
  readonly generatingOutlineCount: number;
  readonly courseGenerating: boolean;
  readonly agentBuilding: boolean;
}

export function shouldShowNarrationUnvoicedNotice(
  gate: NarrationUnvoicedNoticeGate,
): gate is NarrationUnvoicedNoticeGate & { readonly courseId: string } {
  return (
    !gate.isPresenting &&
    Boolean(gate.courseId) &&
    gate.ownershipConfirmed &&
    !gate.readOnly &&
    gate.sceneCount > 0 &&
    gate.generatingOutlineCount === 0 &&
    !gate.courseGenerating &&
    !gate.agentBuilding
  );
}

export interface NarrationUnvoicedNoticeProps {
  readonly courseId: string;
}

export function NarrationUnvoicedNotice({ courseId }: NarrationUnvoicedNoticeProps) {
  const { t } = useI18n();
  const { issues } = useCourseIssues();
  const { handOff } = useAgentFix();
  const [dismissed, setDismissed] = useState(false);

  const unvoicedCount = useMemo(
    () =>
      issues.filter(
        (issue) =>
          issue.kind === 'speech-without-audio' && issue.evidence !== 'local-audio-unchecked',
      ).length,
    [issues],
  );

  if (dismissed || unvoicedCount === 0) return null;

  const handleFix = () => {
    if (!handOff) return;
    handOff({
      courseId,
      prefill: t('classroom.narrationUnvoicedFixPrefill'),
    });
  };

  return (
    <div
      role="status"
      data-testid="narration-unvoiced-notice"
      className="flex shrink-0 items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <AlertTriangle
        className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        {t('classroom.narrationUnvoiced', { count: unvoicedCount })}
      </span>
      {handOff !== null ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="narration-unvoiced-fix"
          onClick={handleFix}
          className="h-6 shrink-0 border-amber-300 bg-white/80 text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100 dark:hover:bg-amber-900/60"
        >
          {t('edit.issues.fixWithAgent')}
        </Button>
      ) : null}
      <button
        type="button"
        data-testid="narration-unvoiced-dismiss"
        aria-label={t('common.close')}
        onClick={() => setDismissed(true)}
        className="shrink-0 rounded p-0.5 text-amber-700 hover:bg-amber-200/60 hover:text-amber-900 dark:text-amber-300 dark:hover:bg-amber-900/60 dark:hover:text-amber-100"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
