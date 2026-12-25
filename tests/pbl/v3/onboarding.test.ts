import { expect, it } from 'vitest';
import { projectTourSteps } from '@/components/scene-renderers/pbl/v3/tour-steps';
import { stepsForWorkbench } from '@/lib/pbl/v3/onboarding';

it('uses the installed application capability without adding a learning step', () => {
  const without = stepsForWorkbench({});
  expect(without).toHaveLength(4);
  expect(without).not.toContain('application');
  const withApp = stepsForWorkbench({ application: { title: 'App', description: 'Try it' } });
  expect(withApp).toHaveLength(5);
  expect(withApp.filter((step) => step !== 'application')).toEqual(without);
});

it('includes the avatar question field in the four-stage control spotlight when it is available', () => {
  const steps = (started: boolean) =>
    projectTourSteps({
      fourStage: true,
      paneOpen: false,
      waitingToStart: !started,
      showPaneComposer: started,
    });
  const spotlight = (started: boolean) =>
    steps(started)
      .find((step) => step.id === (started ? 'compactControls' : 'compactAudio'))!
      .target!.flat();

  expect(steps(false).map((step) => step.id)).toContain('compactIntro');
  expect(steps(false).at(-1)?.id).toBe('overviewAfterGuide');
  expect(steps(true).map((step) => step.id)).toContain('compactCompanion');
  expect(spotlight(false)).toContain('[data-pbl-tour="companion-audio"]');
  expect(spotlight(false)).not.toContain('[data-testid="pbl-avatar-composer"]');
  expect(spotlight(true)).toContain('[data-testid="pbl-avatar-composer"]');
});

it('introduces the four-stage panel controls only on the surface that has them', () => {
  const pane = { paneOpen: true, waitingToStart: false, showPaneComposer: true };
  const steps = projectTourSteps({ ...pane, fourStage: true });
  expect(steps.find((step) => step.id === 'assistantPane')?.target).toEqual([
    ['[data-pbl-tour="conversation"] > header'],
  ]);
  expect(steps.some((step) => step.id === 'compactControls')).toBe(false);
  const withoutInput = projectTourSteps({ ...pane, fourStage: true, showPaneComposer: false });
  expect(withoutInput.map((step) => step.id)).toContain('conversationPane');
  expect(withoutInput.map((step) => step.id)).not.toContain('reply');
  expect(projectTourSteps(pane).map((step) => step.id)).toContain('conversationPane');
});
