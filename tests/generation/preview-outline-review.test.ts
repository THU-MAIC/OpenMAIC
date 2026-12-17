// @vitest-environment jsdom
/**
 * The preview never confirms an outline on a timer. A `countdown` run shows
 * the outline-ready card while the run counts down to its own confirmation;
 * opening the review (mid-stream or on that card) holds the run first, and
 * the learner's edit is confirmed with `confirm-outline`. A `wait` run shows
 * the review and waits for the learner.
 */
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next, { type i18n as I18n } from 'i18next';

import enUS from '@/lib/i18n/locales/en-US.json';
import type { RunView } from '@/lib/generation-run-client/types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let i18n: I18n;
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options ?? {}),
    locale: 'en-US',
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams('run=run-AAAAAAAAAAAAAAAA'),
}));
const followed = vi.hoisted(() => ({ view: null as RunView | null }));
vi.mock('@/lib/generation-run-client/use-generation-run', () => ({
  useGenerationRun: () => ({
    view: followed.view,
    status: 'live',
    caughtUp: true,
    refresh: async () => {},
  }),
}));
vi.mock('@/lib/model-settings/use-model-settings', () => ({
  useModelCapabilities: () => ({ webSearch: false }),
}));
const commands = vi.hoisted(() => ({
  confirmOutline: vi.fn(async (..._args: unknown[]) => ({
    state: 'generating',
    outlineRevision: 2,
  })),
  holdOutline: vi.fn(async (..._args: unknown[]) => {}),
}));
vi.mock('@/lib/generation-run-client/commands', () => ({
  confirmOutline: commands.confirmOutline,
  holdOutline: commands.holdOutline,
  retryPausedRun: vi.fn(),
}));

import GenerationPreviewPage from '@/app/generation-preview/page';
import { RunApiError } from '@/lib/generation-run-client/api';
import { applyRunEvent, viewFromSnapshot } from '@/lib/generation-run-client/reducer';
import { event, outline, snapshot } from '../generation-run-client/fixtures';

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    lng: 'en-US',
    resources: { 'en-US': { translation: enUS } },
    interpolation: { escapeValue: false },
  });
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
});

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  commands.confirmOutline.mockClear();
  commands.holdOutline.mockClear();
  sessionStorage.clear();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.replaceChildren();
  vi.useRealTimers();
});

function render(view: RunView) {
  followed.view = view;
  if (!root) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(createElement(GenerationPreviewPage)));
}

const outlines = [outline(0, 'Light'), outline(1, 'Sugar')];
const ready = { outlines, languageDirective: 'English', taskEngineMode: false };

function streaming(outlineReview: 'wait' | 'countdown'): RunView {
  const base = snapshot({ state: 'outlining', step: 'outline' });
  let view = viewFromSnapshot({
    ...base,
    input: { ...base.input, agents: { mode: 'preset', agentIds: [] }, outlineReview },
  });
  view = applyRunEvent(view, event(2, 'outline_item', { index: 0, outline: outlines[0] }));
  return view;
}

const reviewEntry = () =>
  host.querySelector(`[aria-label="${enUS.generation.outlineExpandHint}"]`) as HTMLElement | null;
const editor = () => host.textContent?.includes(enUS.generation.outlineEditorTitle) ?? false;
const confirmButton = () =>
  [...host.querySelectorAll('button')].find((button) =>
    button.textContent?.includes(enUS.generation.confirmAndGenerateCourse),
  ) ?? null;

/** The outline is ready; a countdown run counts down to its own confirmation. */
function outlineReady(view: RunView, countdown: boolean): RunView {
  let next = applyRunEvent(view, event(3, 'outline_ready', { revision: 1, outline: ready }));
  next = applyRunEvent(next, event(4, 'state', { state: 'awaiting_outline_confirmation' }));
  if (countdown) {
    next = applyRunEvent(
      next,
      event(5, 'outline_review', {
        outlineReview: 'countdown',
        autoConfirmAt: new Date(Date.now() + 2500).toISOString(),
      }),
    );
  }
  return next;
}

/** Type into a field the way React sees it. */
function typeInto(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const prototype = Object.getPrototypeOf(field) as object;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('the preview of a run that confirms its outline after a countdown', () => {
  it('shows the outline-ready card from the run, and never confirms on a timer', () => {
    render(outlineReady(streaming('countdown'), true));
    expect(host.textContent).toContain(enUS.generation.reviewOutlineAutoContinue);
    expect(editor()).toBe(false);
    expect(reviewEntry()).not.toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(commands.confirmOutline).not.toHaveBeenCalled();
    expect(commands.holdOutline).not.toHaveBeenCalled();
  });

  it('shows the countdown of a snapshot read while the run waits', () => {
    const base = snapshot({
      state: 'awaiting_outline_confirmation',
      outline: { ...ready, revision: 1 },
      outlineAutoConfirmAt: new Date(Date.now() + 2000).toISOString(),
    });
    const view = viewFromSnapshot({
      ...base,
      input: {
        ...base.input,
        agents: { mode: 'preset', agentIds: [] },
        outlineReview: 'countdown',
      },
    });
    expect(view.outlineAutoConfirmAt).toBe(base.outlineAutoConfirmAt);
    render(view);
    expect(host.textContent).toContain(enUS.generation.reviewOutlineAutoContinue);
  });

  it('holds the run when the review opens on the outline-ready card, and confirms the edit', async () => {
    let view = outlineReady(streaming('countdown'), true);
    render(view);
    act(() => reviewEntry()!.click());
    await settle();
    expect(commands.holdOutline).toHaveBeenCalledTimes(1);
    expect(editor()).toBe(true);
    // The hold made the run a waiting one.
    view = applyRunEvent(
      view,
      event(6, 'outline_review', { outlineReview: 'wait', autoConfirmAt: null }),
    );
    render(view);
    act(() => vi.advanceTimersByTime(10_000));
    expect(editor()).toBe(true);
    expect(commands.confirmOutline).not.toHaveBeenCalled();

    const title = host.querySelector('textarea') as HTMLTextAreaElement;
    act(() => typeInto(title, 'Edited here'));
    act(() => confirmButton()!.click());
    await settle();
    expect(commands.confirmOutline).toHaveBeenCalledTimes(1);
    const edits = commands.confirmOutline.mock.calls[0]![1] as Array<{ title: string }>;
    expect(edits[0]!.title).toBe('Edited here');
  });

  it('holds the run when the review opens while the outline streams', async () => {
    render(streaming('countdown'));
    act(() => reviewEntry()!.click());
    await settle();
    expect(commands.holdOutline).toHaveBeenCalledTimes(1);
    expect(editor()).toBe(true);
  });

  it('says so when the run already went on before the hold', async () => {
    commands.holdOutline.mockImplementationOnce(async () => {
      throw new RunApiError(409, 'RUN_STATE_CONFLICT', 'confirmed', 'x');
    });
    render(outlineReady(streaming('countdown'), true));
    act(() => reviewEntry()!.click());
    await settle();
    await settle();
    expect(host.textContent).toContain(enUS.generation.outlineAlreadyContinued);
    expect(commands.confirmOutline).not.toHaveBeenCalled();
  });
});

describe('the preview of a run that waits for its outline', () => {
  it.each(['coding', 'practice', 'scenario'])(
    'keeps the coding recommendation available until confirming %s',
    async (final) => {
      const project = {
        ...outline(1, 'Build a sun tracker'),
        type: 'pbl',
        pblConfig: {
          projectTopic: 'Sun tracker',
          projectDescription: 'Plot daylight hours.',
          targetSkills: ['Plotting'],
          recommendedMode: 'coding',
        },
      };
      const view = applyRunEvent(
        streaming('wait'),
        event(3, 'outline_ready', { revision: 1, outline: { ...ready, outlines: [project] } }),
      );
      render(applyRunEvent(view, event(4, 'state', { state: 'awaiting_outline_confirmation' })));
      const copy = enUS.generation;
      const trigger = [...host.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label') === copy.pblSubtypeCoding,
      )!;
      await act(async () => trigger.click());
      const choices = () => [
        ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[aria-pressed]'),
      ];
      const pick = async (label: string) => {
        const btn = choices().find((b) => b.getAttribute('aria-label') === label)!;
        await act(async () => btn.click());
        expect(btn.getAttribute('aria-pressed')).toBe('true');
        expect(trigger.getAttribute('aria-label')).toBe(label);
        expect(choices()).toHaveLength(3);
        expect(commands.confirmOutline).not.toHaveBeenCalled();
      };
      const options = [
        [copy.pblSubtypeCoding, copy.pblCodingHint, '🧑‍💻'],
        [copy.pblSubtypeProject, copy.pblProjectHint, '🚀'],
        [copy.pblSubtypeScenario, copy.pblScenarioHint, '🎭'],
      ] as const;
      expect(choices()).toHaveLength(options.length);
      for (const [index, [name, hint, icon]] of options.entries()) {
        const button = choices()[index]!;
        expect(button.getAttribute('aria-label')).toBe(name);
        expect(button.textContent).toContain(name);
        expect(button.querySelector('[aria-hidden]')?.textContent).toBe(icon);
        const description = document.getElementById(button.getAttribute('aria-describedby')!);
        expect(description?.textContent).toBe(hint);
        expect(button.contains(description)).toBe(true);
      }
      expect(choices()[0]?.getAttribute('aria-pressed')).toBe('true');
      await pick(copy.pblSubtypeProject);
      await pick(copy.pblSubtypeCoding);
      await pick(copy.pblSubtypeScenario);
      const brief = () =>
        document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')[1];
      act(() => typeInto(brief()!, 'Discuss the design.'));
      await pick(copy.pblSubtypeCoding);
      expect(brief()).toBeUndefined();
      await pick(copy.pblSubtypeScenario);
      expect(brief()!.value).toBe('Discuss the design.');
      if (final === 'coding') await pick(copy.pblSubtypeCoding);
      if (final === 'practice') await pick(copy.pblSubtypeProject);
      const title = host.querySelector('textarea') as HTMLTextAreaElement;
      act(() => typeInto(title, 'Design a sun tracker'));
      act(() => confirmButton()!.click());
      await settle();
      const edits = commands.confirmOutline.mock.calls[0]![1] as (typeof project)[];
      expect(edits[0]!.pblConfig).toEqual({
        projectTopic: 'Sun tracker',
        projectDescription: 'Plot daylight hours.',
        targetSkills: ['Plotting'],
        ...(final !== 'coding' && { projectMode: 'practice' }),
        ...(final === 'scenario' && {
          scenarioRoleplay: true,
          scenarioBrief: 'Discuss the design.',
        }),
        recommendedMode: 'coding',
      });
    },
  );

  it.each(['practice', undefined])(
    'never offers coding for a %s project',
    async (recommendedMode) => {
      const project = {
        ...outline(1, 'Design a park'),
        type: 'pbl',
        pblConfig: {
          projectTopic: 'Parks',
          projectDescription: 'Planning',
          targetSkills: [],
          recommendedMode,
        },
      };
      const view = applyRunEvent(
        streaming('wait'),
        event(3, 'outline_ready', { revision: 1, outline: { ...ready, outlines: [project] } }),
      );
      render(applyRunEvent(view, event(4, 'state', { state: 'awaiting_outline_confirmation' })));
      const trigger = [...host.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label') === enUS.generation.pblSubtypeProject,
      );
      await act(async () => trigger!.click());
      expect(document.body.textContent).toContain(enUS.generation.pblSubtypeScenario);
      expect(document.body.textContent).not.toContain(enUS.generation.pblSubtypeCoding);
      expect(document.body.textContent).not.toContain(enUS.generation.pblCodingHint);
      expect(document.body.textContent).toContain(enUS.generation.pblProjectHint);
      expect(document.body.textContent).toContain(enUS.generation.pblScenarioHint);
      expect(document.body.textContent).toContain(enUS.generation.pblLearningMode);
      expect(document.body.textContent).not.toContain(enUS.generation.pblRecommendation);
      const choices = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[aria-pressed]'),
      ];
      expect(choices.map((button) => button.getAttribute('aria-label'))).toEqual([
        enUS.generation.pblSubtypeProject,
        enUS.generation.pblSubtypeScenario,
      ]);
      expect(choices[0]!.getAttribute('aria-pressed')).toBe('true');
      await act(async () => choices[1]!.click());
      const brief = () =>
        document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')[1];
      expect(brief()!.value).toBe('Planning');
      act(() => typeInto(brief()!, 'Ask a gardener.'));
      await act(async () => choices[0]!.click());
      await act(async () => choices[1]!.click());
      expect(brief()!.value).toBe('Planning');
      expect(document.body.textContent).toContain(enUS.generation.pblScenarioBrief);
      await act(async () => choices[0]!.click());
      expect(document.body.textContent).not.toContain(enUS.generation.pblScenarioBrief);
      expect(document.body.textContent).not.toContain(enUS.generation.pblSubtypeCoding);
      act(() => confirmButton()!.click());
      await settle();
      const edits = commands.confirmOutline.mock.calls[0]![1] as (typeof project)[];
      expect(edits[0]!.pblConfig).toStrictEqual(project.pblConfig);
    },
  );

  it('opens a role-play project with its original brief and confirms just the scenario edit', async () => {
    const pblConfig = {
      projectTopic: 'Mediation',
      projectDescription: 'Resolve a dispute.',
      targetSkills: ['Listening'],
      scenarioRoleplay: true,
      scenarioBrief: 'Represent the customer.',
    };
    const project = { ...outline(1, 'Discuss a dispute'), type: 'pbl', pblConfig };
    const view = applyRunEvent(
      streaming('wait'),
      event(3, 'outline_ready', { revision: 1, outline: { ...ready, outlines: [project] } }),
    );
    render(applyRunEvent(view, event(4, 'state', { state: 'awaiting_outline_confirmation' })));
    const trigger = [...host.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === enUS.generation.pblSubtypeScenario,
    );
    await act(async () => trigger!.click());
    const choices = document.querySelectorAll('[role="dialog"] button[aria-pressed]');
    expect(choices).toHaveLength(2);
    expect(choices[1]!.getAttribute('aria-pressed')).toBe('true');
    const brief = document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')[1]!;
    expect(brief.value).toBe(pblConfig.scenarioBrief);
    act(() => typeInto(brief, 'Represent the seller.'));
    act(() => confirmButton()!.click());
    await settle();
    const edits = commands.confirmOutline.mock.calls[0]![1] as (typeof project)[];
    expect(edits[0]!.pblConfig).toStrictEqual({
      ...pblConfig,
      scenarioBrief: 'Represent the seller.',
    });
  });

  it('offers the review while the outline streams, without holding', () => {
    render(streaming('wait'));
    act(() => reviewEntry()!.click());
    expect(editor()).toBe(true);
    expect(commands.holdOutline).not.toHaveBeenCalled();
  });

  it('shows the review once the outline is ready, and waits for the learner', () => {
    render(outlineReady(streaming('wait'), false));
    expect(editor()).toBe(true);
    expect(confirmButton()).not.toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(editor()).toBe(true);
    expect(commands.confirmOutline).not.toHaveBeenCalled();
  });

  it.each(['wait', 'countdown'] as const)(
    'keeps a %s review open after streaming completes and the countdown deadline passes',
    async (mode) => {
      let view = streaming(mode);
      render(view);
      act(() => reviewEntry()!.click());
      await settle();
      expect(commands.holdOutline).toHaveBeenCalledTimes(mode === 'countdown' ? 1 : 0);

      view = outlineReady(view, false);
      if (mode === 'countdown') {
        view = applyRunEvent(
          view,
          event(5, 'outline_review', { outlineReview: 'wait', autoConfirmAt: null }),
        );
      }
      render(view);
      act(() => vi.advanceTimersByTime(11_000));
      expect(editor()).toBe(true);
      expect(confirmButton()?.disabled).toBe(false);
      expect(commands.confirmOutline).not.toHaveBeenCalled();

      act(() => confirmButton()!.click());
      await settle();
      expect(commands.confirmOutline).toHaveBeenCalledTimes(1);
    },
  );
});
