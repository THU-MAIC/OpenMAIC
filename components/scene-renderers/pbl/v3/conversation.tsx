'use client';
import { parseFileReference, type FileReference } from '@/lib/pbl/v3/file-reference';
import { hasTaskDrawer, stageCompletionCopy, TASK_DRAWER_LINK } from '@/lib/pbl/v3/presentation';
import { completionHandoff, visibleThroughCursor } from '@/lib/pbl/v3/narration';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { Route, Code2, GraduationCap, ListChecks, MessageSquareText } from 'lucide-react';
import { TextBlock } from '@/components/workbench/chat/text-block';
import { ThinkingBlock } from '@/components/workbench/chat/thinking-block';
import { ReplySuggestions } from './reply-suggestions';
import { ReplyCopyButton } from './reply-copy-button';
import { WaitingBar } from '@/components/workbench/chat/waiting-bar';
import { ToolActivity } from './tool-activity';
import { ConversationHistory } from './conversation-history';
import { ConversationViewport } from './conversation-scroll';
import { UserBubble } from '@/components/workbench/chat/user-bubble';
import { useI18n } from '@/lib/hooks/use-i18n';
import { learnerFacingRole } from '@/lib/pbl/v3/mentor-identity';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import { ROLE_PERSONAS } from '@/lib/pbl/v3/personas';
import { AvatarDisplay } from '@/components/ui/avatar-display';

const accents = {
  mentor: 'border-violet-400/40 text-violet-700 dark:text-violet-300',
  discussion: 'border-sky-400/40 text-sky-700 dark:text-sky-300',
  planner: 'border-emerald-400/40 text-emerald-700 dark:text-emerald-300',
  coder: 'border-amber-400/40 text-amber-700 dark:text-amber-300',
};
const icons = {
  mentor: GraduationCap,
  discussion: MessageSquareText,
  planner: ListChecks,
  coder: Code2,
};
type Part = LearningConversationEntry['parts'][number];
type ToolPart = Extract<Part, { kind: 'tool' }>;
// Keep the OpenPBL turn order. Only adjacent tool calls form a group; prose/thinking splits it.
function groupParts(parts: Part[]) {
  const groups: (Part | ToolPart[])[] = [];
  for (const part of parts) {
    // Streaming can reserve an empty prose slot between cards. It has no
    // visible content and must not introduce an extra pair of flex gaps.
    if (
      part.kind !== 'tool' &&
      !part.text.trim() &&
      !(part.kind === 'thinking' && part.headline?.text.trim())
    )
      continue;
    const previous = groups.at(-1);
    if (part.kind === 'tool') {
      if (Array.isArray(previous)) previous.push(part);
      else groups.push([part]);
    } else groups.push(part);
  }
  return groups;
}
function AgentTurn({
  entry,
  files,
  onOpenReport,
  completion,
  persona = false,
  journey,
  children,
}: {
  entry: LearningConversationEntry;
  files?: readonly string[];
  completion?: ReturnType<typeof stageCompletionCopy>;
  onOpenReport?: () => void;
  children?: ReactNode;
  /** Show the role as a named character, with its face, instead of a role label. */
  persona?: boolean;
  journey?: LearningView['state']['journey'];
}) {
  const { t, locale } = useI18n();
  const role = learnerFacingRole(entry.speaker === 'user' ? 'mentor' : entry.speaker, journey);
  const Icon = icons[role];
  // Keep the turn visibly alive between text blocks and after completed tools.
  // Thinking and running tools already carry their own animated status.
  const hasActiveIndicator = entry.parts.some((part) =>
    part.kind === 'tool' ? part.status === 'running' : part.kind === 'thinking' && part.streaming,
  );
  const copyText = entry.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])).join('\n\n');
  const parts = entry.parts.filter((part) => part.kind !== 'tool' || !part.recovered);
  const handoff = completionHandoff(entry, completion?.instruction, completion?.afterMention);
  const confirmed = handoff && entry.parts[handoff.part];
  if (
    !parts.length &&
    (entry.pausedByLearner ||
      !['running', 'failed', 'cancelled', 'interrupted'].includes(entry.status ?? ''))
  )
    return null;
  return (
    <article
      className="group/turn min-w-0 space-y-1.5"
      data-testid="pbl-agent-turn"
      data-status={entry.status}
      data-turn-id={entry.id}
    >
      {persona ? (
        <div className="flex items-center gap-2.5" data-testid="pbl-agent-persona">
          <span
            className="size-9 shrink-0 overflow-hidden rounded-full bg-muted ring-2"
            style={{ '--tw-ring-color': ROLE_PERSONAS[role].color } as CSSProperties}
          >
            <AvatarDisplay src={ROLE_PERSONAS[role].avatar} alt="" />
          </span>
          <span className="min-w-0 leading-tight">
            <span className="block text-sm font-semibold text-foreground">
              {t(`pblV3.personas.${role}`)}
            </span>
            <span className={`block text-[11px] font-medium ${accents[role]}`}>
              {t(`pblV3.roles.${role}`)}
            </span>
          </span>
        </div>
      ) : (
        <div className={`flex items-center gap-2 text-[13px] font-medium ${accents[role]}`}>
          <span className="inline-flex size-[22px] items-center justify-center rounded-full bg-current/10">
            <Icon size={14} />
          </span>
          {t(`pblV3.roles.${role}`)}
        </div>
      )}
      <div
        className={`pbl-assistant-bubble flex min-w-0 flex-col gap-[5px] rounded-xl rounded-tl-md border-l-2 px-3 py-2.5 ${accents[role]}`}
      >
        {groupParts(parts).map((part) =>
          Array.isArray(part) ? (
            <div key={part[0].id} className="flex flex-col gap-3">
              {/* Whiteboard and pointer calls are tool calls like any other in the stream. */}
              <ToolActivity tools={part} t={t} />
              {part.some((tool) => tool.acknowledgeResponse) && (
                <p className="text-foreground">{t('pblV3.journey.acceptedResponse')}</p>
              )}
              {part.some(
                (tool) =>
                  tool.action === 'complete' &&
                  tool.status === 'succeeded' &&
                  (!confirmed || tool === confirmed || tool.projectCompleted),
              ) && (
                <p className="text-foreground" data-testid="pbl-completion-handoff">
                  {part.some((tool) => tool.projectCompleted)
                    ? t('pblV3.reportCopy.completed')
                    : (handoff?.text ??
                      completion?.instruction ??
                      t('pblV3.journey.completionHandoff'))}
                </p>
              )}
              {onOpenReport &&
                part.some(
                  (tool) =>
                    tool.action === 'complete' &&
                    tool.status === 'succeeded' &&
                    tool.projectCompleted,
                ) && (
                  <button
                    data-pbl-report-handoff
                    className="pbl-report-action rounded-lg px-3 py-2 text-xs font-semibold"
                    onClick={onOpenReport}
                  >
                    {t('pblV3.report')}
                  </button>
                )}
            </div>
          ) : part.kind === 'thinking' ? (
            <ThinkingBlock
              key={part.id}
              headline={part.headline?.locale === locale ? part.headline.text : null}
              text={
                part.headline && part.headline.locale !== locale && !part.text.trim()
                  ? part.headline.text
                  : part.text
              }
              streaming={part.streaming}
              startedAt={part.startedAt}
              endedAt={part.endedAt}
              t={t}
            />
          ) : part.kind === 'text' ? (
            <div className="pbl-teaching-prose text-foreground" key={part.id}>
              <TextBlock
                text={part.text}
                streaming={part.streaming}
                paced={journey === 'four-stage' && !!entry.currentStage}
                variant="lesson"
                teachingParagraphs={journey === 'four-stage'}
                lessonFiles={files}
              />
            </div>
          ) : null,
        )}
        {entry.status === 'running' && !entry.pausedByLearner && !hasActiveIndicator && (
          <WaitingBar t={t} />
        )}
        {!entry.pausedByLearner &&
          (entry.status === 'failed' ||
            entry.status === 'cancelled' ||
            entry.status === 'interrupted') && (
            <p role="status" className="text-xs text-muted-foreground">
              {t(
                `pblV3.run.${entry.status === 'cancelled' ? 'cancelled' : (entry.failure ?? 'unavailable')}`,
              )}
            </p>
          )}
      </div>
      {copyText && <ReplyCopyButton text={copyText} />}
      {children}
    </article>
  );
}
function ConversationEntry({
  entry,
  milestones,
  files,
  onOpenReport,
  completion,
  persona,
  journey,
  children,
}: {
  entry: LearningConversationEntry;
  milestones?: LearningView['milestones'];
  files?: readonly string[];
  completion?: ReturnType<typeof stageCompletionCopy>;
  onOpenReport?: () => void;
  persona?: boolean;
  journey?: LearningView['state']['journey'];
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const boundary = entry.boundary;
  const milestone = boundary && milestones?.[boundary.milestoneIndex];
  // Earlier four-stage conversations saved the same plan label as the seven-stage journey.
  const step =
    boundary?.step === 'plan' &&
    milestone &&
    milestone.id === boundary.milestoneId &&
    milestone.stages[boundary.stageIndex] === 'planImplementation'
      ? 'planImplementation'
      : boundary?.step;
  return entry.boundary ? (
    <div
      key={entry.id}
      role="separator"
      className="flex items-center gap-3 py-2 text-[11px] text-muted-foreground"
    >
      <span className="h-px flex-1 bg-border" />
      <Route size={13} />
      <span>
        M{entry.boundary.milestoneIndex + 1} · {entry.boundary.milestoneTitle} ·{' '}
        {entry.boundary.stageIndex + 1}/{entry.boundary.total} {t(`pblV3.journey.steps.${step}`)}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  ) : entry.speaker === 'user' ? (
    <UserBubble
      key={entry.id}
      tone="primary"
      text={entry.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])).join('\n')}
    />
  ) : (
    <AgentTurn
      key={entry.id}
      entry={
        entry.pausedByLearner && entry.displayCursor
          ? visibleThroughCursor(entry, entry.displayCursor)
          : entry
      }
      files={files}
      onOpenReport={onOpenReport}
      persona={persona}
      journey={journey}
      completion={completion}
    >
      {children}
    </AgentTurn>
  );
}
export function LearningConversation({
  view,
  actionsDisabled,
  sent,
  requesting = false,
  continuingReplyId,
  modalActive = false,
  pendingMessage = null,
  waitingToStart = false,
  onOpenFile,
  onOpenReport,
  reportAction,
  onHistoryOpenChange,
  onOpenTask,
  overview,
  suggestions,
  onPickSuggestion,
}: {
  view: LearningView;
  actionsDisabled: boolean;
  onOpenReport?: () => void;
  reportAction?: ReactNode;
  onHistoryOpenChange?: (open: boolean) => void;
  onOpenFile?: (reference: FileReference) => void;
  onOpenTask?: () => void;
  overview?: ReactNode;
  suggestions?: { turnId: string; labels: readonly string[] } | null;
  onPickSuggestion?: (message: string) => void;
  sent: number;
  requesting?: boolean;
  continuingReplyId?: string;
  modalActive?: boolean;
  pendingMessage?: LearningConversationEntry | null;
  waitingToStart?: boolean;
}) {
  const { t } = useI18n();
  const entries: LearningConversationEntry[] =
    view.conversation ??
    view.messages.map((m, i) => ({
      id: `${i}`,
      speaker: m.role === 'user' ? 'user' : (view.role ?? 'mentor'),
      parts: [{ kind: 'text', id: `${i}`, text: m.text }],
    }));
  const openReference = (event: MouseEvent<HTMLElement>, dismiss?: () => void) => {
    const anchor = (event.target as Element).closest('a');
    const href = anchor?.getAttribute('href') ?? '';
    if (href === TASK_DRAWER_LINK) {
      event.preventDefault();
      if (hasTaskDrawer(view) && onOpenTask) {
        if (dismiss) event.stopPropagation();
        dismiss?.();
        onOpenTask();
      }
      return;
    }
    if (!href.startsWith('#pbl-file=')) return;
    event.preventDefault();
    const reference = parseFileReference(href);
    // The current public file list remains authoritative, including old history links.
    if (reference && view.files.includes(reference.path) && onOpenFile) {
      // A portal also bubbles through the live conversation; navigate only once.
      if (dismiss) event.stopPropagation();
      dismiss?.();
      onOpenFile(reference);
    }
  };
  // Where the role is a companion it is shown as one here too: the same face and name.
  const persona = !!view.explainBoard;
  const completion = stageCompletionCopy(view, t, actionsDisabled);
  // A continued reply already owns the pending bubble while the host requeues it.
  const continuingLast = !!continuingReplyId && entries.at(-1)?.id === continuingReplyId;
  const placeholder =
    !continuingLast && (requesting || view.busy) && !entries.some((e) => e.status === 'running');
  if (waitingToStart) {
    // An ordinary reading pane: no tail observer runs before the learner starts. The card
    // takes the pane's whole height, so its start action sits at the pane's own bottom edge
    // instead of floating in the middle of the text.
    return (
      <div
        className="pbl-start-pane flex min-h-0 flex-1 flex-col overflow-hidden p-4"
        data-testid="pbl-project-start"
        tabIndex={0}
      >
        {overview}
      </div>
    );
  }
  return (
    <ConversationViewport
      key={view.id}
      header={overview}
      sent={sent}
      hidden={modalActive}
      generating={requesting || view.busy || entries.some((entry) => entry.status === 'running')}
      onClick={(event) => openReference(event)}
    >
      <ConversationHistory
        id={view.id}
        journey={view.state.journey}
        onOpenChange={onHistoryOpenChange}
        sources={view.conversationHistory ?? []}
        milestones={view.milestones}
        renderEntry={(entry, dismiss) => (
          <div onClick={(event) => openReference(event, dismiss)}>
            <ConversationEntry
              entry={entry}
              milestones={view.milestones}
              files={view.files}
              journey={view.state.journey}
              persona={persona}
              onOpenReport={
                onOpenReport
                  ? () => {
                      dismiss();
                      onOpenReport();
                    }
                  : undefined
              }
            />
          </div>
        )}
      />
      {entries.some((entry) => entry.omitted) && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('pblV3.conversationLimited')}
        </p>
      )}
      {!entries.length && !view.busy && !requesting && (
        <p className="text-sm text-muted-foreground">{t('pblV3.journey.startConversation')}</p>
      )}
      {entries.map((entry) => (
        <ConversationEntry
          key={entry.id}
          entry={entry}
          milestones={view.milestones}
          files={view.files}
          completion={entry.currentStage ? completion : undefined}
          onOpenReport={reportAction ? undefined : onOpenReport}
          journey={view.state.journey}
          persona={persona}
        >
          {suggestions?.turnId === entry.id && onPickSuggestion && (
            <ReplySuggestions labels={suggestions.labels} onPick={onPickSuggestion} />
          )}
        </ConversationEntry>
      ))}
      {pendingMessage && <ConversationEntry entry={pendingMessage} journey={view.state.journey} />}
      {placeholder && (
        <AgentTurn
          journey={view.state.journey}
          persona={persona}
          entry={{ id: 'queued', speaker: view.role ?? 'mentor', status: 'running', parts: [] }}
        />
      )}
      {reportAction && (
        <div className="pbl-advance-bar min-w-0 rounded-lg" data-ready={!view.busy}>
          {reportAction}
        </div>
      )}
    </ConversationViewport>
  );
}
