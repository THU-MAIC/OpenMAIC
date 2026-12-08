// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ProjectCast } from '@/components/scene-renderers/pbl/v3/project-cast';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it.each([
  { journey: 'four-stage' as const, roles: ['mentor', 'planner', 'coder'] },
  { journey: undefined, roles: ['discussion', 'planner', 'coder', 'mentor'] },
])('introduces the companions for journey=$journey', ({ journey, roles }) => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    createElement(ProjectCast, {
      details: {
        title: 'Project',
        description: '',
        instructorName: '',
        milestoneCount: 1,
        taskCount: 4,
      },
      journey,
      started: false,
      onStart: vi.fn(),
      onContinue: vi.fn(),
    }),
  );
  const cards = host.querySelectorAll('[data-testid="pbl-cast-member"]');
  expect(cards).toHaveLength(roles.length);
  roles.forEach((role, index) =>
    expect(cards[index].textContent).toContain(`pblV3.personas.${role}`),
  );
  expect(cards[0].textContent).toContain(
    journey ? 'cast.returningMentor.line' : 'cast.discussion.line',
  );
});
