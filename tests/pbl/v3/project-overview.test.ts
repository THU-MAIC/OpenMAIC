// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectOverview } from '@/components/scene-renderers/pbl/v3/project-overview';
import { textUnits } from '@/lib/video-export/text-units';
import type { ProjectHeroDetails } from '@/lib/pbl/project-hero';
import type { LearningView } from '@/lib/pbl/v3/types';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, args?: { count: number }) => (args ? key + ':' + args.count : key),
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hero: ProjectHeroDetails = {
  title: 'Reliability project',
  description: 'Project-level goal.',
  finishedWork: 'Project-level finished application.',
  instructorName: 'Mentor',
  milestoneCount: 1,
  taskCount: 7,
};
type Milestones = NonNullable<LearningView['milestones']>;
const milestone: Milestones[number] = {
  id: 'one',
  title: 'Service recovery',
  optional: false,
  stages: [],
};
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function render(
  milestones: Milestones,
  projectHero = hero,
  startAction?: ReactNode,
  fourStage = false,
) {
  const view = {
    title: hero.title,
    milestones,
    state: { journey: fourStage ? 'four-stage' : undefined },
  } as LearningView;
  await act(async () =>
    root.render(createElement(ProjectOverview, { view, hero: projectHero, startAction })),
  );
}
const occurrences = (text: string) => host.textContent!.split(text).length - 1;

it('releases the overview scroll surface when the card enters the transcript', async () => {
  await render([milestone], hero, createElement('button', null, 'Start'));
  const body = host.querySelector<HTMLDivElement>('.pbl-overview-scroll')!;
  expect(body.classList.contains('overflow-y-auto')).toBe(true);
  expect(body.tabIndex).toBe(0);

  await render([milestone]);
  expect(body.classList.contains('overflow-y-auto')).toBe(false);
  expect(body.hasAttribute('tabindex')).toBe(false);
});

it('preserves a single milestone goal and outcome that differ from the project summary', async () => {
  await render([
    {
      ...milestone,
      goal: 'Milestone-specific goal.',
      outcome: 'Milestone-specific outcome.',
      concepts: ['Bounded retries'],
      deliverables: ['A recoverable session'],
    },
  ]);
  for (const text of [
    hero.description,
    hero.finishedWork!,
    'Milestone-specific goal.',
    'Milestone-specific outcome.',
    'Bounded retries',
    'A recoverable session',
  ])
    expect(occurrences(text)).toBe(1);
});

it('omits only identical single-milestone goal and outcome summaries', async () => {
  await render([{ ...milestone, goal: hero.description, outcome: hero.finishedWork }]);
  expect(occurrences(hero.description)).toBe(1);
  expect(occurrences(hero.finishedWork!)).toBe(1);
});

it('keeps milestone text when project-level summaries are absent', async () => {
  await render([{ ...milestone, goal: 'Local goal.', outcome: 'Local outcome.' }], {
    ...hero,
    description: '',
    finishedWork: undefined,
  });
  expect(occurrences('Local goal.')).toBe(1);
  expect(occurrences('Local outcome.')).toBe(1);
});

it('preserves each milestone summary in multi-milestone projects', async () => {
  await render([
    { ...milestone, goal: hero.description, outcome: hero.finishedWork },
    { ...milestone, id: 'two', goal: 'Second goal.', outcome: 'Second outcome.' },
  ]);
  expect(occurrences(hero.description)).toBe(2);
  expect(occurrences(hero.finishedWork!)).toBe(2);
  expect(occurrences('Second goal.')).toBe(1);
  expect(occurrences('Second outcome.')).toBe(1);
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  'reveals the opened guide within a scaled card (four-stage: %s, reduced motion: %s)',
  async (fourStage, reduced) => {
    await render([milestone], hero, createElement('button', null, 'Start'), fourStage);
    const guide = host.querySelector('details')!;
    const body = host.querySelector<HTMLDivElement>('.pbl-overview-scroll')!;
    const scrollBy = vi.fn();
    Object.defineProperties(body, {
      clientHeight: { value: 200 },
      scrollHeight: { value: 600 },
      scrollBy: { value: scrollBy },
    });
    Object.defineProperty(body.firstElementChild!, 'clientHeight', { value: 22 });
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 180, 100));
    const bounds = vi
      .spyOn(guide, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 134, 180, 124));
    vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
    async function toggle(open: boolean) {
      await act(async () => {
        const toggled = new Promise<void>((resolve) =>
          guide.addEventListener('toggle', () => resolve(), { once: true }),
        );
        guide.open = open;
        await toggled;
      });
    }
    try {
      await toggle(true);
      expect(scrollBy).toHaveBeenCalledWith({ top: 126, behavior: reduced ? 'instant' : 'smooth' });
      await toggle(false);
      bounds.mockReturnValue(new DOMRect(0, 80, 180, 70));
      await toggle(true);
      expect(scrollBy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it('leads with the work and the first decision, leaving the authored route inside the disclosure', async () => {
  await render(
    [
      {
        ...milestone,
        stages: ['learnAndDecide', 'planImplementation', 'implementAndTest', 'recapAndQuiz'],
        concepts: ['Retries'],
        goal: 'Milestone goal',
        outcome: 'Milestone result',
        deliverables: [hero.finishedWork!, 'A recoverable service'],
      },
    ],
    hero,
    createElement('button', null, 'Start'),
    true,
  );
  const body = host.querySelector('.pbl-overview-content')!;
  const [workflow, details] = body.querySelectorAll('details');
  expect(details.open).toBe(false);
  const lead = body.querySelector('.pbl-overview-result')!;
  expect(lead.textContent).toContain(hero.finishedWork);
  expect(lead.nextElementSibling!.textContent).toContain(milestone.title);
  expect(lead.nextElementSibling!.textContent).toContain('pblV3.overview.firstDecision');
  expect(details.textContent).not.toContain(hero.description);
  expect(details.textContent).not.toContain('Milestone goal');
  expect(details.textContent).not.toContain('Milestone result');
  expect(details.querySelector('ol')?.getAttribute('aria-label')).toBe(
    'pblV3.overview.milestoneCount:1',
  );
  expect(details.querySelector('li details')).toBeNull();
  expect(details.textContent).toContain('Retries');
  expect(details.textContent).toContain('A recoverable service');
  expect(workflow.textContent).toContain('pblV3.journey.steps.recapAndQuiz');
  expect(details.textContent).not.toContain(hero.finishedWork);
  expect(host.querySelector('[aria-live]')).toBeNull();
});

it('uses an authored goal when a project with several milestones has no final work, and keeps each milestone readable', async () => {
  const topic = 'How shared notes work';
  await render(
    [
      {
        ...milestone,
        outcome: 'Only the first stage result.',
      },
      {
        ...milestone,
        id: 'two',
        title: 'Delivery',
        stages: ['recapAndQuiz'],
        optional: true,
        concepts: ['Conflicts'],
        deliverables: ['A conflict report'],
      },
    ],
    { ...hero, finishedWork: undefined, description: topic },
    undefined,
    true,
  );
  const lead = host.querySelector('.pbl-overview-result')!;
  expect(lead.textContent).toContain(topic);
  expect(lead.textContent).toContain('pblV3.overview.projectGoal');
  expect(lead.textContent).not.toContain('Only the first stage result.');
  const details = host.querySelectorAll('details')[1]!;
  await act(async () => {
    details.open = true;
  });
  const route = details.querySelector('ol')!;
  expect(route.getAttribute('aria-label')).toBe('pblV3.overview.milestoneCount:2');
  expect([...route.children]).toHaveLength(2);
  expect(route.children[0]?.textContent).toContain(milestone.title);
  expect(route.children[0]?.querySelector('details')).toBeNull();
  const second = route.children[1]!.querySelector('details')!;
  expect(second.open).toBe(false);
  expect(second.querySelector('summary')?.textContent).toContain('Delivery');
  await act(async () => second.querySelector('summary')!.click());
  expect(second.open).toBe(true);
  expect(details.textContent).toContain('Conflicts');
  expect(details.textContent).toContain('A conflict report');
  expect(details.textContent).toContain('pblV3.optional');
  expect(details.textContent).not.toContain('pblV3.journey.steps.recapAndQuiz');
  expect(details.textContent).not.toContain('Only the first stage result.');
});

async function readFull(container: Element, budget: number) {
  const details = container.querySelector('details')!;
  const summary = details.querySelector('summary')!;
  const preview = container.firstElementChild!.textContent!;
  expect(textUnits(preview)).toBeLessThanOrEqual(budget);
  summary.focus();
  await act(async () => {
    const toggled = new Promise<void>((resolve) =>
      details.addEventListener('toggle', () => resolve(), { once: true }),
    );
    summary.click();
    await toggled;
  });
  expect(document.activeElement).toBe(summary);
  expect(details.open).toBe(true);
  const full = details.lastElementChild!;
  const passages = Array.from(full.querySelectorAll('span'), (part) => part.textContent!);
  for (const part of passages) expect(textUnits(part)).toBeLessThanOrEqual(budget);
  return { preview, full, passages };
}

it('keeps complete original passages in one full-text disclosure, including long English and Chinese sentences and unbroken text', async () => {
  const first = 'A project with a concrete result. ';
  const second =
    'Walk through the return path and compare the result with a separate implementation. ';
  const raw =
    first +
    second.repeat(4) +
    '\n\n' +
    '逐条记录可观察到的结果并列出存在差异的地方'.repeat(17) +
    '。\n' +
    'e\u0301'.repeat(200);
  await render([milestone], { ...hero, finishedWork: raw }, undefined, true);
  const reader = host.querySelector('.pbl-overview-result > div')!;
  const { preview, full, passages } = await readFull(reader, 90);
  expect(full.textContent).toBe(raw);
  expect(preview).toBe(first + second);
  for (const part of passages) expect(part).not.toMatch(/^\p{Mark}/u);
});

it('shows every concept immediately and keeps the full list of longer deliverables available', async () => {
  const concepts = Array.from({ length: 11 }, (_, i) => '概念' + i);
  const deliverables = ['An editable report', 'After reopening '.repeat(23), 'The final evidence'];
  await render([{ ...milestone, concepts, deliverables }], hero, undefined, true);
  const details = host.querySelectorAll('details')[1]!;
  await act(async () => {
    details.open = true;
  });
  const fields = Array.from(details.querySelectorAll('h6'));
  const list = (label: string) => fields.find((h) => h.textContent === label)!.nextElementSibling!;
  const knowledge = list('pblV3.overview.concepts');
  expect(Array.from(knowledge.querySelectorAll('li'), (item) => item.textContent)).toEqual(
    concepts,
  );
  expect(knowledge.parentElement!.querySelector('summary')).toBeNull();
  const read = await readFull(list('pblV3.overview.deliverables'), 110);
  expect(Array.from(read.full.querySelectorAll('li'), (item) => item.textContent)).toEqual(
    deliverables,
  );
});

it('keeps an unusually long multiline title in the scroll area while Start stays available', async () => {
  const title = 'Building a timeline\n'.repeat(18) + 'with an audit trail';
  await render(
    [],
    { ...hero, title, finishedWork: undefined, description: '' },
    createElement('button', null, 'Start'),
    true,
  );
  const body = host.querySelector('.pbl-overview-scroll')!;
  const short = body.querySelector('h3')!;
  expect(short.textContent).not.toContain('audit trail');
  expect(short.textContent!.split('\n').length).toBeLessThanOrEqual(5);
  const { full } = await readFull(short.parentElement!, 72);
  expect(full.textContent).toBe(title);
  expect(host.querySelector('.pbl-overview-footer button')?.textContent).toBe('Start');
  expect(host.querySelector('.pbl-overview-result')).toBeNull();
});

it('opens the complete original in a browser without Intl.Segmenter', async () => {
  const original =
    'A timetable links destinations. ' + '去下一站👩‍🔬'.repeat(58) + ' e\u0301'.repeat(24);
  vi.stubGlobal('Intl', Object.create(Intl, { Segmenter: { value: undefined } }));
  vi.resetModules();
  try {
    const { ProjectOverview: FallbackOverview } =
      await import('@/components/scene-renderers/pbl/v3/project-overview');
    const view = {
      title: hero.title,
      milestones: [milestone],
      state: { journey: 'four-stage' },
    } as LearningView;
    await act(async () =>
      root.render(
        createElement(FallbackOverview, { view, hero: { ...hero, finishedWork: original } }),
      ),
    );
    const reader = host.querySelector('.pbl-overview-result > div')!;
    const { full, passages } = await readFull(reader, 90);
    expect(full.textContent).toBe(original);
    for (const part of passages) {
      expect(part).not.toMatch(/^[\u200d🔬\p{Mark}]/u);
      expect(part).not.toMatch(/[👩\u200d]$/u);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
