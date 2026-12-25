import 'server-only';
import { fourStageAdvanceKey } from '@/lib/pbl/v3/presentation';
import { projectLocales as locales } from '@/lib/server/project-locales';

export function mentorDisplayName(locale: string) {
  return (locales[locale] ?? locales['en-US']!).pblV3.personas.mentor;
}

/** A mentor can acknowledge a verified grade even when the environment or model is offline. */
export function quizClosingText(
  locale: string | undefined,
  quiz: { score: number; total: number },
  final: boolean,
) {
  const copy = (locales[locale ?? 'en-US'] ?? locales['en-US']!).pblV3.completion;
  return (final ? copy.quizProject : copy.quizMilestone)
    .replace('{{score}}', String(quiz.score))
    .replace('{{total}}', String(quiz.total));
}

/** Exact localized controls, independent of the Agent response language. */
export function visibleProductLabels(
  locale = 'en-US',
  nextStep?: string,
  nextMilestone = false,
  finishing = false,
  fourStage = false,
) {
  const p = (locales[locale] ?? locales['en-US']!).pblV3;
  const steps: Record<string, string> = p.journey.steps;
  const advance = fourStage && fourStageAdvanceKey(nextStep);
  return {
    projectFiles: p.files,
    task: p.journey.taskTitle,
    submitDecision: p.submitDecision,
    runTests: p.runTests,
    submitQuiz: p.submitQuiz,
    resubmit: p.resubmit,
    build: p.build,
    continue: advance
      ? p.journey.advance[advance]
      : nextStep
        ? p.journey.enterStep.replace('{{step}}', () => steps[nextStep] ?? nextStep)
        : nextMilestone
          ? p.journey.enterMilestone
          : finishing
            ? p.journey.finishProject
            : p.next,
    report: p.report,
    refresh: p.refresh,
    restore: p.recoverWorkspace,
    toggleWorkspace: p.ide.toggleWorkspace,
    toggleAssistant: p.ide.toggleAssistant,
    application: p.application.open,
    applicationChoice: p.application.yourChoice,
    applicationRestart: p.application.restart,
    applicationCollapse: p.application.collapse,
    applicationHelp: p.application.help,
    applicationNewTab: p.application.newTab,
    applicationReopen: p.application.reopen,
    applicationRestore: p.application.restore,
  };
}
