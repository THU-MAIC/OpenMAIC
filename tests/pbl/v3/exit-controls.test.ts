// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearningView } from '@/lib/pbl/v3/types';

const mocks = vi.hoisted(() => ({
  narration: { playing: false } as Record<string, unknown>,
  companion: null as Record<string, unknown> | null,
  renderSpeech: false,
}));
// A translation shows its key and, where the copy names the exit, the label it was given.
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: { action?: string }) =>
      options?.action ? `${key}<${options.action}>` : key,
  }),
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-narration', () => ({
  Narrated: ({ children }: { children: (narration: unknown) => ReactNode }) =>
    children(mocks.narration),
}));
vi.mock('@/components/scene-renderers/pbl/v3/companion', () => ({
  CompactCompanion: (props: Record<string, unknown>) => {
    mocks.companion = props;
    return props.stageAdvance as ReactNode;
  },
  Companion: (props: Record<string, unknown>) => {
    mocks.companion = props;
    return mocks.renderSpeech ? (props.speech as ReactNode) : null;
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/explain-board', () => ({ ExplainBoard: () => null }));
import { CompanionLayer } from '@/components/scene-renderers/pbl/v3/companion-layer';
import { ProductionContext } from '@/components/scene-renderers/pbl/v3/production-context';
import { reportHandoffTarget } from '@/components/scene-renderers/pbl/v3/report-handoff-target';
import { TaskDock } from '@/components/scene-renderers/pbl/v3/task-dock';
import { TeachingRunNotice } from '@/components/scene-renderers/pbl/v3/teaching-run-notice';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  mocks.narration = { playing: false, tools: [], hidden: new Set(), kept: new Set(), clears: 0 };
  mocks.companion = null;
  mocks.renderSpeech = false;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const steps = ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'];
function study(stageIndex: number, stage: unknown, extra: Partial<LearningView> = {}) {
  return {
    id: 'study',
    busy: false,
    actions: ['chat', 'next'],
    role: 'discussion',
    state: {
      status: 'running',
      milestones: [{ milestoneId: 'first', status: 'active' }],
      position: { milestoneId: 'first', milestoneIndex: 0, stageIndex },
      collected: { first: { decisions: [] } },
    },
    stage,
    milestones: [{ id: 'first', title: 'First', stages: steps }],
    conversation: [],
    evaluation: null,
    roleRun: null,
    ...extra,
  } as unknown as LearningView;
}
const teaching = study(0, { kind: 'mentor_say', agent: 'discussion' });
const bar = () => host.querySelector('[data-testid="pbl-advance-bar"]');

describe('the exit in the conversation pane', () => {
  const dock = (props: Partial<Parameters<typeof TaskDock>[0]> = {}) => {
    const options = {
      view: teaching,
      children: null,
      action: createElement('button', null, 'Next'),
      ...props,
    };
    return act(async () => root.render(createElement(TaskDock, options)));
  };

  it('waits while the tutor has the floor, then asks for attention when it appears', async () => {
    await dock({ exitHeld: true, action: null });
    expect(bar()).toBeNull();
    // Meanwhile the dock says what the step offers, naming the exit that will appear.
    expect(host.querySelector('.pbl-task-hint')!.textContent).toBe(
      'pblV3.journey.hints.teaching<pblV3.journey.enterStep>',
    );
    await dock();
    expect(bar()!.getAttribute('data-attention')).toBe('true');
    expect(bar()!.querySelector('button')!.disabled).toBe(false);
  });

  it.each([
    [0, { kind: 'mentor_say', agent: 'discussion' }, 'teaching', 'pblV3.journey.enterStep'],
    [2, { kind: 'produce', agent: 'planner', writes: 'plan' }, 'plan', 'pblV3.journey.enterStep'],
    [3, { kind: 'produce', agent: 'coder', writes: 'code' }, 'code', 'pblV3.journey.enterStep'],
    // The last step of the last milestone ends the project.
    [6, { kind: 'mentor_say', agent: 'mentor' }, 'recap', 'pblV3.journey.finishProject'],
  ] as const)(
    'names the exit in the step hint of the task drawer (%s)',
    async (index, stage, step, label) => {
      await dock({ view: study(index, stage) });
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!.click(),
      );
      expect(host.querySelector('[role="region"]')!.textContent).toContain(
        `pblV3.journey.hints.${step}<${label}>`,
      );
    },
  );
});

describe('the plan and code drawer', () => {
  const drawer = (view: LearningView) =>
    act(async () => root.render(createElement(ProductionContext, { view })));

  it('says that leaving the step accepts the saved version, without a review status', async () => {
    await drawer(
      study(2, { kind: 'produce', agent: 'planner', writes: 'plan', reviewRequired: true }),
    );
    expect(host.textContent).toContain('pblV3.journey.planArtifact<pblV3.journey.enterStep>');
    // The plan step has no accepted plan to point back to.
    expect(host.textContent).not.toContain('pblV3.journey.planReference');
    expect(host.textContent).not.toMatch(/review/i);
    expect(host.textContent).not.toContain('pblV3.journey.savedVersion');
  });

  it('keeps the accepted plan beside the code it is written from', async () => {
    const view = study(3, {
      kind: 'produce',
      agent: 'coder',
      writes: 'code',
      reviewRequired: true,
    });
    view.state.collected.first!.plan = { revision: 0 } as never;
    view.state.collected.first!.planReviewCompleted = true;
    await drawer(view);
    expect(host.textContent).toContain('pblV3.journey.planReference');
    expect(host.textContent).toContain('pblV3.journey.codeArtifact<pblV3.journey.enterStep>');
    expect(host.textContent).not.toMatch(/review/i);
  });
});

describe('the exit beside the companion', () => {
  const layer = (
    view: LearningView,
    command = vi.fn(async () => true),
    slots?: { compactStageAdvance: ReactNode; compactTestAction: ReactNode },
  ) =>
    act(async () =>
      root.render(
        createElement(CompanionLayer, {
          ...slots,
          view,
          acceptedRetry: '',
          board: { whiteboard: null, lastSeq: null },
          boardOpen: false,
          onBoard: () => {},
          onPoint: () => {},
          onTold: () => {},
          waitingToStart: false,
          startAction: null,
          task: 'task',
          onOpenTask: () => {},
          assistantMode: 'closed',
          onAssistantMode: () => {},
          introducing: false,
          pendingAction: null,
          pendingMessage: null,
          pending: false,
          disabled: false,
          blockedReason: null,
          inputId: 'input',
          text: '',
          onTextChange: () => {},
          speechActive: false,
          onSpeechActiveChange: () => {},
          command,
        }),
      ),
    );

  it('renders the formatted live passage in the avatar while preserving IDE links and the pause control', async () => {
    const togglePause = vi.fn();
    mocks.renderSpeech = true;
    mocks.narration = {
      ...mocks.narration,
      playing: true,
      togglePause,
      speech: {
        id: 'say',
        text: 'Checklist Open the plan',
        markdown: '### Checklist\n\n[Open the plan](PLAN.md)',
        streaming: true,
      },
    };
    await layer({ ...teaching, busy: true, files: ['PLAN.md'] });
    expect(host.querySelector('h3')?.textContent).toBe('Checklist');
    const file = host.querySelector<HTMLAnchorElement>('a[href="#pbl-file=PLAN.md"]')!;
    expect(file.textContent).toBe('Open the plan');
    await act(async () => file.click());
    expect(togglePause).not.toHaveBeenCalled();
    await act(async () => host.querySelector('h3')!.click());
    expect(togglePause).toHaveBeenCalledOnce();
  });

  it('comes with the task card, once the reply that opened it has been told', async () => {
    const command = vi.fn(async () => true);
    // The server has recorded the opening, but the playhead is still telling it.
    mocks.narration = { ...mocks.narration, playing: true };
    await layer(teaching, command);
    expect(mocks.companion).toMatchObject({ continueLabel: undefined, task: undefined });
    mocks.narration = { ...mocks.narration, playing: false };
    await layer(teaching, command);
    expect(mocks.companion).toMatchObject({
      continueLabel: 'pblV3.journey.enterStep',
      task: 'task',
    });
    (mocks.companion!.onContinue as () => void)();
    expect(command).toHaveBeenCalledWith('next');
    // A later answer takes the floor again; the exit returns when it has been given.
    await layer({ ...teaching, busy: true }, command);
    expect(mocks.companion).toMatchObject({ continueLabel: undefined, task: undefined });
  });

  it('delivers the four-stage exit and in-stage action in separate slots while narration plays', async () => {
    const view = study(2, { kind: 'produce', agent: 'coder', writes: 'code' });
    view.state.journey = 'four-stage';
    const compactStageAdvance = createElement('button', null, 'Next step');
    const compactTestAction = createElement('button', null, 'Retest');
    mocks.narration = { ...mocks.narration, playing: true };
    await layer(view, undefined, { compactStageAdvance, compactTestAction });
    expect(mocks.companion!.stageAdvance).toBe(compactStageAdvance);
    expect(mocks.companion!.inStageAction).toBe(compactTestAction);
    expect(mocks.companion).not.toHaveProperty('speech');
    expect(mocks.companion).not.toHaveProperty('task');
  });

  it('never offers the tests in place of an exit that is waiting', async () => {
    const tests = { kind: 'check', checker: 'tests' };
    mocks.narration = { ...mocks.narration, playing: true };
    await layer(study(4, tests, { actions: ['evaluate', 'next'] }));
    expect(mocks.companion!.continueLabel).toBeUndefined();
    // Running the tests is the learner's own action and is not held back.
    const command = vi.fn(async () => true);
    await layer(study(4, tests, { actions: ['evaluate'] }), command);
    expect(mocks.companion!.continueLabel).toBe('pblV3.runTests');
    (mocks.companion!.onContinue as () => void)();
    expect(command).toHaveBeenCalledWith('evaluate');
  });

  it('keeps an older cancelled four-stage opening recoverable beside the avatar', async () => {
    const view = study(
      0,
      { kind: 'dialogue', agent: 'discussion' },
      {
        actions: [],
        roleRun: { status: 'cancelled', canRetry: true, failure: null },
      },
    );
    view.state.journey = 'four-stage';
    const command = vi.fn(async () => true);
    await layer(view, command);
    const recovery = () => mocks.companion!.recovery as { label: string; run: () => void };
    expect(recovery().label).toBe('pblV3.retryResponse');
    recovery().run();
    expect(command).toHaveBeenCalledWith('retry');
    await layer({ ...view, actions: ['chat'], canResumeOpening: true }, command);
    expect(recovery().label).toBe('pblV3.resumeOpening');
    recovery().run();
    expect(command).toHaveBeenCalledWith('begin', { resumeOpening: true });
    expect(mocks.companion!.taskLabel).toBeUndefined();
  });

  it('names the end of the project on the last step', async () => {
    await layer(study(6, { kind: 'mentor_say', agent: 'mentor' }));
    expect(mocks.companion!.continueLabel).toBe('pblV3.journey.finishProject');
  });
});

it('offers a retry when a turn ended without a reply', async () => {
  const onRetry = vi.fn();
  await act(async () =>
    root.render(
      createElement(TeachingRunNotice, {
        run: { status: 'failed', failure: 'incomplete', canRetry: true },
        disabled: false,
        onRetry,
      }),
    ),
  );
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('pblV3.run.incomplete');
  await act(async () => host.querySelector('button')!.click());
  expect(onRetry).toHaveBeenCalledOnce();
});

it('hands the finished project over to the toolbar report button', () => {
  // The project ends with the learner's click, so the conversation holds no report entrance.
  const workbench = document.createElement('section');
  workbench.innerHTML =
    '<button data-pbl-tour="report"></button><div class="pbl-conversation-scroll"></div>';
  document.body.append(workbench);
  const toolbar = workbench.querySelector<HTMLButtonElement>('[data-pbl-tour="report"]')!;
  toolbar.getBoundingClientRect = () => ({ left: 0, top: 0, width: 80, height: 24 }) as DOMRect;
  // jsdom lays nothing out; the button is what is on screen at its own centre.
  Object.assign(document, { elementsFromPoint: () => [toolbar] });
  try {
    expect(reportHandoffTarget(workbench)).toBe(toolbar);
    toolbar.disabled = true;
    expect(reportHandoffTarget(workbench)).toBeNull();
  } finally {
    Reflect.deleteProperty(document, 'elementsFromPoint');
    workbench.remove();
  }
});

describe('exit copy in every language', () => {
  const locales = readdirSync('lib/i18n/locales').filter((file) => file.endsWith('.json'));
  it.each(locales)('%s names the exit where the learner is told to use it', (file) => {
    const { pblV3 } = JSON.parse(readFileSync(`lib/i18n/locales/${file}`, 'utf8'));
    const { journey } = pblV3;
    // These are rendered with the label of the exit button.
    for (const text of [
      journey.hints.teaching,
      journey.hints.recap,
      journey.hints.plan,
      journey.hints.code,
      journey.planArtifact,
      journey.codeArtifact,
    ])
      expect(text).toContain('{{action}}');
    // These are rendered as they are.
    for (const text of [
      journey.planReference,
      pblV3.overview.advance,
      pblV3.pendingActions.finish,
      pblV3.run.incomplete,
      pblV3.run.missing,
      pblV3.exit.artifactUnchanged,
      pblV3.exit.planChanged,
      pblV3.exit.buildRequired,
    ]) {
      expect(text.trim()).not.toBe('');
      expect(text).not.toContain('{{');
    }
    // Accepting a version is the click itself; no review status is shown for it.
    for (const key of ['planReview', 'codeReview', 'reviewApproved', 'reviewPending'])
      expect(journey).not.toHaveProperty(key);
  });
});
