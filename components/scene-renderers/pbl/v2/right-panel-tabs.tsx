'use client';

/**
 * Scenario projects show the submission panel during preparation and
 * gain a briefing tab once the learner enters the scenario.
 *
 * Both panels stay MOUNTED and are toggled with CSS visibility (not unmounted).
 * This is deliberate: the submission panel owns an in-flight post-submit
 * evaluation stream and a draft modal; unmounting it on a tab switch would
 * abort the evaluation and drop local state. Hiding it leaves all of that
 * running untouched.
 */

import { useState } from 'react';
import { BookOpen, Upload } from 'lucide-react';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import { cn } from '@/lib/utils/cn';
import { useI18n } from '@/lib/hooks/use-i18n';
import { PBLV2SubmissionPanel, type SubmissionEvaluationStatus } from './submission';
import { ScenarioBriefing } from './scene-stage/scenario-briefing';
import { shouldShowScenarioBriefing } from './scenario-briefing-gate';

type RightPanelTab = 'submission' | 'briefing';

interface Props {
  readonly project: PBLProjectV2;
  readonly onProjectChange: (next: PBLProjectV2) => void;
  readonly onEvaluationStatusChange: (status: SubmissionEvaluationStatus | null) => void;
  readonly onInstructorStreamingChange: (active: boolean) => void;
  readonly instructorStreaming: boolean;
}

export function PBLV2RightPanelTabs({
  project,
  onProjectChange,
  onEvaluationStatusChange,
  onInstructorStreamingChange,
  instructorStreaming,
}: Props) {
  const { t } = useI18n();
  // Default to the submission tab so the panel behaves exactly as before until
  // the learner actively reaches for the briefing.
  const [selectedTab, setTab] = useState<RightPanelTab>('submission');
  const showBriefing = shouldShowScenarioBriefing(project);
  const tab = showBriefing ? selectedTab : 'submission';

  return (
    <div className="flex h-full flex-col">
      {showBriefing && (
        <div className="shrink-0 px-4 pt-4">
          <div
            role="tablist"
            aria-label={t('pbl.v2.briefing.tablistLabel')}
            className="flex w-full rounded-full border border-cyan-100/[0.12] bg-slate-700/[0.26] p-1"
          >
            <TabButton
              active={tab === 'submission'}
              onClick={() => setTab('submission')}
              icon={<Upload className="h-3.5 w-3.5" />}
              label={t('pbl.v2.briefing.submissionTab')}
            />
            <TabButton
              active={tab === 'briefing'}
              onClick={() => setTab('briefing')}
              icon={<BookOpen className="h-3.5 w-3.5" />}
              label={t('pbl.v2.briefing.briefingTab')}
            />
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div className={cn('h-full', tab !== 'submission' && 'hidden')}>
          <PBLV2SubmissionPanel
            project={project}
            onProjectChange={onProjectChange}
            onEvaluationStatusChange={onEvaluationStatusChange}
            onInstructorStreamingChange={onInstructorStreamingChange}
            instructorStreaming={instructorStreaming}
          />
        </div>
        {showBriefing && (
          <div className={cn('h-full', tab !== 'briefing' && 'hidden')}>
            <ScenarioBriefing project={project} />
          </div>
        )}
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  label,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly icon: React.ReactNode;
  readonly label: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'flex flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
        active
          ? 'bg-primary/90 text-primary-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
}
