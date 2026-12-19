import { expect } from '@playwright/test';
import { test } from '../fixtures/pbl-learning-events';
import { seedServerDocument, uniqueStageId } from '../fixtures/server-seed';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import { defaultTheme } from '../fixtures/test-data/slide-theme';
import type { LearningView } from '@/lib/pbl/v3/types';
import { markRecoveredTeachingTools } from '@/lib/pbl/v3/conversation';

test('PBL conversation stays in the host classroom through expansion, scene navigation and refresh', async ({
  page,
  learningEvents,
}) => {
  test.setTimeout(120000);
  await page.addInitScript(
    (settings) => {
      localStorage.setItem('locale', 'en-US');
      localStorage.setItem('maic:account:settings-storage', settings);
    },
    createSettingsStorage({ sidebarCollapsed: false }),
  );
  const stageId = uniqueStageId('pbl-ui');
  await seedServerDocument(page, {
    stage: {
      id: stageId,
      name: 'Programming course',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    scenes: [
      {
        id: 'overview',
        stageId,
        type: 'slide',
        title: 'Course overview',
        order: 0,
        content: {
          type: 'slide',
          canvas: {
            id: 'overview-slide',
            viewportSize: 1000,
            viewportRatio: 0.5625,
            theme: defaultTheme,
            elements: [
              {
                type: 'text',
                id: 'intro-text',
                content: 'Course overview',
                left: 50,
                top: 50,
                width: 900,
                height: 100,
              },
            ],
          },
        },
      },
      {
        id: 'project',
        stageId,
        type: 'pbl',
        title: 'Practice project',
        order: 1,
        content: { type: 'pbl', projectV3: { id: 'greeting-python-lab', version: '1.1.0' } },
        actions: [],
      },
    ],
    outline: {
      outlines: [],
      generationComplete: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  const view = {
    onboardingCompleted: true,
    id: 'ui-study',
    revision: 8,
    activitySequence: 10,
    title: 'Greeting project',
    task: { title: 'Implement a greeting', goal: 'Connect input to output' },
    environmentId: 'fixture-environment',
    environment: { state: 'running', ready: true },
    recovery: null,
    state: {
      status: 'running',
      position: { milestoneIndex: 0, milestoneId: 'greeting', stageIndex: 0 },
      milestones: [{ milestoneId: 'greeting', status: 'active' }],
      collected: { greeting: { decisions: [] } },
      decisionRevisions: {},
      lastSequence: 1,
    },
    stage: {
      kind: 'mentor_say',
      agent: 'discussion',
      say: 'Explain',
      studentActions: ['chat', 'next'],
    },
    milestones: [
      {
        id: 'greeting',
        title: 'Implement a greeting',
        optional: false,
        stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
      },
      {
        id: 'normalize',
        title: 'Extend the greeting',
        optional: false,
        stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
      },
    ],
    role: 'discussion',
    actions: ['chat'],
    files: ['PLAN.md'],
    busy: false,
    messages: [],
    roleRun: null,
    decisions: [],
    questions: [],
    evaluation: null,
    conversation: [
      {
        id: 'u1',
        speaker: 'user',
        parts: [{ kind: 'text', id: '1', text: 'I do not understand return.' }],
      },
      {
        id: 'a1',
        speaker: 'discussion',
        parts: [
          { kind: 'text', id: '2', text: 'Return sends a value to the caller.' },
          { kind: 'tool', id: '3', action: 'review', status: 'succeeded' },
          { kind: 'text', id: '4', text: 'Where does the value go?' },
        ],
      },
    ],
  } as unknown as LearningView;
  let fileReadFailures = 0;
  let failDecision = true;
  let decisionGate: Promise<void> | null = null;
  let decisionEntered = () => {};
  let openings = 0;
  let failOpening = true;
  let advances = 0;
  let collections = 0;
  let failCollection = true;
  let testRun = 0;
  let evaluateGate: Promise<void> | null = null;
  let evaluateEntered = () => {};
  let collectGate: Promise<void> | null = null;
  let collectEntered = () => {};
  let chatGate: Promise<void> | null = null;
  let chatEntered = () => {};
  let chatRequests = 0;
  let delayChatAcceptance = false;
  let failChatAck = false;
  let rejectChat = false;
  let streamRequests = 0;
  let openRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/pbl/v3/events') streamRequests++;
  });
  await page.route('**/api/pbl/v3**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('project') === '1') {
      expect(route.request().headers()['x-openmaic-sandbox']).toBe('1');
      return route.fulfill({
        json: {
          hero: {
            title: view.title,
            description: 'Build a greeting application with your project tutor.',
            gains: ['Review plans and code', 'Run tests'],
            instructorName: 'Project tutor',
            milestoneCount: 2,
            taskCount: 14,
          },
          started: true,
        },
      });
    }
    const command =
      route.request().method() === 'POST' ? route.request().postDataJSON()?.command : undefined;
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'open')
      openRequests++;
    if (command?.type === 'save')
      return route.fulfill({ status: 503, json: { error: { code: 'SANDBOX_UNAVAILABLE' } } });
    if (command?.type === 'decide') {
      if (decisionGate) {
        const gate = decisionGate;
        decisionGate = null;
        decisionEntered();
        await gate;
      }
      if (failDecision) {
        failDecision = false;
        return route.fulfill({ status: 503, json: { error: { code: 'SANDBOX_UNAVAILABLE' } } });
      }
      view.state.collected.greeting!.decisions = [{ id: 'storage', chosen: 'list', revision: 1 }];
      view.revision++;
      return route.fulfill({ json: { view } });
    }
    if (command?.type === 'chat') {
      chatRequests++;
      const delayed = delayChatAcceptance,
        failAck = failChatAck,
        rejected = rejectChat;
      delayChatAcceptance = false;
      failChatAck = false;
      rejectChat = false;
      const accept = () => {
        view.conversation!.push({
          id: `user-${command.id}`,
          commandId: command.id,
          speaker: 'user',
          parts: [{ kind: 'text', id: command.id, text: command.text }],
        });
        view.activitySequence!++;
      };
      if (!delayed && !rejected) accept();
      if (chatGate) {
        const gate = chatGate;
        chatGate = null;
        chatEntered();
        await gate;
      }
      if (rejected)
        return route.fulfill({ status: 503, json: { error: { code: 'SANDBOX_UNAVAILABLE' } } });
      if (delayed) accept();
      // The server preserves a completed review while answering a follow-up.
      view.activitySequence!++;
      // Reload may cancel the held request; acceptance and SSE are independent.
      return (
        failAck
          ? route.fulfill({ status: 503, json: { error: { code: 'SANDBOX_UNAVAILABLE' } } })
          : route.fulfill({ json: { view } })
      ).catch(() => {});
    }
    if (command?.type === 'evaluate') {
      if (evaluateGate) {
        const gate = evaluateGate;
        evaluateGate = null;
        evaluateEntered();
        await gate;
      }
      testRun++;
      view.evaluation = {
        id: `test-run-${testRun}`,
        state: 'running',
        stdout: 'PRIVATE DRIVER OUTPUT',
        stderr: 'PRIVATE STDERR',
      };
      view.actions = ['chat', 'evaluate'];
      view.revision++;
      return route.fulfill({ json: { view } });
    }
    if (command?.type === 'collect') {
      if (collectGate) {
        const gate = collectGate;
        collectGate = null;
        collectEntered();
        await gate;
      }
      collections++;
      expect(command.evaluationId).toBe(view.evaluation?.id);
      if (failCollection) {
        failCollection = false;
        return route.fulfill({
          status: 503,
          json: { error: { code: 'SANDBOX_UNAVAILABLE', message: 'private error' } },
        });
      }
      const passed = testRun > 1;
      view.state.collected.greeting!.tests = {
        id: view.evaluation!.id,
        status: passed ? 'passed' : 'failed',
        publicDiagnostics: {
          kind: 'assertion',
          summary: 'Safe assessment feedback',
          reportGenerated: true,
          caseResults: [
            { id: 'append', label: 'Add one task', passed },
            { id: 'order', label: 'Keep the original order', passed: true },
          ],
        },
      } as NonNullable<LearningView['state']['collected'][string]['tests']>;
      view.evaluation = null;
      view.actions = passed ? ['chat', 'evaluate', 'next'] : ['chat', 'evaluate'];
      view.revision++;
      return route.fulfill({ json: { view } });
    }
    if (command?.type === 'next' && view.stage.kind === 'check' && view.stage.checker === 'tests') {
      expect(view.actions).toContain('next');
      view.stage = {
        kind: 'check',
        checker: 'quiz',
        studentActions: ['chat', 'quiz', 'next'],
      } as LearningView['stage'];
      view.state.position.stageIndex = 5;
      view.actions = ['chat', 'quiz'];
      view.questions = [
        { q: 'What does return do?', options: ['Gives a value back', 'Prints text'] },
      ];
      view.revision++;
      return route.fulfill({ json: { view } });
    }
    if (command?.type === 'next') {
      expect(view.actions).toContain('next');
      advances++;
      view.stage = {
        kind: 'dialogue',
        agent: 'discussion',
        studentActions: ['chat', 'decide', 'next'],
      } as LearningView['stage'];
      view.state.position.stageIndex = 1;
      view.actions = ['chat', 'decide'];
      view.decisions = [
        {
          id: 'storage',
          prompt: 'Where will tasks live?',
          options: [{ id: 'list', label: 'A Python list' }],
        },
      ];
      view.needsOpening = true;
      view
        .conversation!.findLast((entry) => entry.speaker !== 'user')!
        .parts.push({
          kind: 'text',
          id: 'decision-directions-text',
          text: 'Open [Current task](#pbl-task) in the drawer above the message input to submit your decisions and reasons.',
        });
      view.revision++;
      return route.fulfill({ json: { view } });
    }
    if (
      route.request().method() === 'POST' &&
      route.request().postDataJSON()?.command?.type === 'begin'
    ) {
      openings++;
      if (failOpening) {
        failOpening = false;
        return route.fulfill({
          status: 503,
          json: { error: { code: 'SANDBOX_UNAVAILABLE', message: 'Private provider diagnostic' } },
        });
      }
      view.needsOpening = false;
      return route.fulfill({ json: { view } });
    }
    if (new URL(route.request().url()).searchParams.has('file')) {
      if (fileReadFailures > 0) {
        fileReadFailures--;
        return route.fulfill({ status: 503, json: { error: { code: 'SANDBOX_UNAVAILABLE' } } });
      }
      return route.fulfill({
        json: {
          text:
            new URL(route.request().url()).searchParams.get('file') === 'src/main.py'
              ? Array.from({ length: 80 }, (_, i) => `line_${i + 1} = ${i + 1}`).join('\n')
              : '## Greeting plan\nConnect input to a returned greeting.',
          changes: [{ start: 30, end: 32, kind: 'added' }],
          hash: 'a'.repeat(64),
        },
      });
    }
    // Also supports local combination with the companion workbench PR.
    if (new URL(route.request().url()).pathname.endsWith('/workspace'))
      return route.fulfill({
        json: {
          environmentId: view.environmentId,
          revision: view.revision,
          epoch: 0,
          canEdit: view.actions.includes('edit'),
          canManageFiles: false,
          canRun: false,
          planning: view.stage.kind === 'produce' && view.stage.writes === 'plan',
          commands: [],
          terminals: [],
        },
      });
    if (new URL(route.request().url()).pathname.endsWith('/report'))
      return route.fulfill({
        json: {
          studyId: view.id,
          project: { id: 'greeting', version: '1', title: view.title },
          revision: 8,
          requiredComplete: false,
          milestones: [],
          evidence: [],
          counts: {},
          conversations: [],
          truncated: false,
        },
      });
    return route.fulfill({ json: view });
  });
  const publishLearning = await learningEvents(() => ({
    view,
    workbench: {
      environmentId: view.environmentId!,
      revision: view.revision,
      epoch: 0,
      canEdit: view.actions.includes('edit'),
      canManageFiles: false,
      canRun: false,
      planning: view.stage.kind === 'produce' && view.stage.writes === 'plan',
      commands: [],
      terminals: [],
    },
  }));
  await page.goto(`/classroom/${stageId}`);
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.getByTestId('pbl-v3-workspace')).toBeVisible();
  const ide = page.getByTestId('pbl-ide');
  await expect(ide.locator('.monaco-editor .view-lines')).toContainText('Greeting plan');
  fileReadFailures = 1;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(ide.getByRole('alert')).toHaveText(/\S/);
  await expect(ide.getByLabel('File could not be read', { exact: true })).toBeVisible();
  await ide.screenshot({ path: 'test-results/pbl-ide-read-failure.png' });
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(ide.getByRole('alert')).toBeEmpty();
  await expect(ide.getByLabel('File could not be read', { exact: true })).toHaveCount(0);
  await ide.screenshot({ path: 'test-results/pbl-ide-read-recovered.png' });

  const baselineConversation = view.conversation!;
  view.conversation = [
    {
      id: 'pbl-role-feedback:turn-1',
      inputId: 100,
      speaker: 'mentor',
      status: 'running',
      parts: [
        {
          kind: 'tool',
          id: 'early-complete',
          action: 'complete',
          name: 'complete_stage',
          status: 'failed',
          args: { studentFeedback: 'Earlier completion attempt' },
          result: { error: 'The closing section is not open yet.' },
        },
        { kind: 'text', id: 'recap-text', text: 'Your reflection is recorded.' },
      ],
    },
  ];
  view.activitySequence!++;
  publishLearning();
  const transcript = page.getByRole('log', { name: 'Learning conversation' });
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="failed"]'),
  ).toHaveCount(1);
  await transcript.screenshot({ path: 'test-results/pbl-tool-before-recovery.png' });
  view.conversation[0].parts.push({
    kind: 'tool',
    id: 'committed-complete',
    action: 'complete',
    name: 'complete_stage',
    status: 'succeeded',
    result: { readyForStudentConfirmation: true },
  });
  view.conversation = markRecoveredTeachingTools(view.conversation);
  view.activitySequence!++;
  publishLearning();
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="failed"]'),
  ).toHaveCount(0);
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="succeeded"]'),
  ).toHaveCount(1);
  await expect(transcript.getByText('Your reflection is recorded.', { exact: true })).toBeVisible();
  await transcript.screenshot({ path: 'test-results/pbl-tool-after-recovery.png' });
  view.conversation[0].parts.push(
    {
      kind: 'tool',
      id: 'advance-failed',
      action: 'skill',
      name: 'read_next_skill',
      args: { studentFeedback: 'The learner understood this section.' },
      status: 'failed',
      result: { error: 'File access is temporarily unavailable.' },
    },
    {
      kind: 'tool',
      id: 'reread-succeeded',
      action: 'skill',
      name: 'read_next_skill',
      args: {},
      status: 'succeeded',
    },
  );
  view.conversation = markRecoveredTeachingTools(view.conversation);
  view.activitySequence!++;
  publishLearning();
  // Completed groups fold automatically, including a group with a failed call.
  await transcript.getByRole('button', { name: '3 tool calls · 1 failed' }).click();
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="failed"]'),
  ).toHaveCount(1);
  view.conversation[0].parts.push({
    kind: 'tool',
    id: 'advance-succeeded',
    action: 'skill',
    name: 'read_next_skill',
    args: { studentFeedback: 'The learner understood this section.' },
    status: 'succeeded',
  });
  view.conversation = markRecoveredTeachingTools(view.conversation);
  view.activitySequence!++;
  publishLearning();
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="failed"]'),
  ).toHaveCount(0);
  for (const studentFeedback of [null, false, 0]) {
    view.conversation[0].parts.push(
      {
        kind: 'tool',
        id: `coerced-failure-${studentFeedback}`,
        action: 'skill',
        name: 'read_next_skill',
        args: { studentFeedback },
        status: 'failed',
        result: { error: 'Advancement failed after argument coercion.' },
      },
      {
        kind: 'tool',
        id: `reread-after-${studentFeedback}`,
        action: 'skill',
        name: 'read_next_skill',
        args: {},
        status: 'succeeded',
      },
    );
  }
  view.conversation = markRecoveredTeachingTools(view.conversation);
  view.activitySequence!++;
  publishLearning();
  await expect(
    transcript.locator('[data-testid="workbench-tool-card"][data-status="failed"]'),
  ).toHaveCount(3);
  view.conversation = baselineConversation;
  view.activitySequence!++;
  publishLearning();

  // Show the actual help tool label and expandable payload, without a new UI.
  view.conversation!.push({
    id: 'assistance-preview',
    speaker: 'discussion',
    parts: [
      {
        kind: 'tool',
        id: 'help-preview',
        action: 'tool',
        name: 'respond_to_learner',
        status: 'succeeded',
        args: { response: 'Open PLAN.md from Project files. Allowed edits save automatically.' },
        result: {
          response: 'Open PLAN.md from Project files. Allowed edits save automatically.',
          advancesProgress: false,
        },
      },
    ],
  });
  view.activitySequence!++;
  publishLearning();
  const helpCard = page
    .getByTestId('workbench-tool-card')
    .filter({ hasText: 'Answer your question' });
  await expect(helpCard).toBeVisible();
  await helpCard.getByRole('button').click();
  await expect(helpCard).toContainText('advancesProgress');
  await helpCard.screenshot({ path: 'test-results/pbl-v3-assistance-card.png' });
  view.conversation!.pop();
  view.activitySequence!++;
  publishLearning();
  await expect(helpCard).toHaveCount(0);
  await page.getByRole('button', { name: 'Learning path', exact: true }).click();
  const milestoneMenu = page.getByRole('navigation', { name: 'Learning path' });
  await expect(milestoneMenu.getByText('Implement a greeting', { exact: true })).toBeVisible();
  await expect(milestoneMenu.getByText('Extend the greeting', { exact: true })).toBeVisible();
  await expect(milestoneMenu.getByText('Teaching', { exact: true })).toHaveCount(0);
  await expect(milestoneMenu.locator('li[data-state="active"]')).toHaveCount(1);
  await expect(milestoneMenu.locator('li[data-state="pending"]')).toHaveCount(1);
  const chipBox = (await page
    .getByRole('button', { name: 'Learning path', exact: true })
    .boundingBox())!;
  const menuBox = (await milestoneMenu.boundingBox())!;
  expect(menuBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height);
  expect(menuBox.y).toBeLessThan(chipBox.y + chipBox.height + 12);
  await page.keyboard.press('Escape');
  await expect(milestoneMenu).toHaveCount(0);
  await page.getByLabel('Milestone learning steps', { exact: true }).click();
  await expect(
    page.getByLabel('Milestone learning steps', { exact: true }).locator('..').locator('ol li'),
  ).toHaveCount(7);
  await page.getByLabel('Milestone learning steps', { exact: true }).press('Escape');

  await expect(
    page
      .getByRole('region', { name: 'Current learning step' })
      .getByText('Learn before deciding', { exact: true }),
  ).toBeVisible();
  const task = page.getByRole('region', { name: 'Current learning step', exact: true });
  const details = page.getByRole('region', { name: 'Current task details', exact: true });
  await expect(task.getByText('1/7', { exact: true })).toBeVisible();
  view.needsOpening = true;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect.poll(() => openings).toBe(1);
  const openingRetry = page
    .getByTestId('pbl-input-blocked')
    .getByRole('button', { name: 'Retry step opening', exact: true });
  await expect(openingRetry).toBeVisible();
  await page.getByLabel('Your message', { exact: true }).fill('My unsent answer');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  expect(openings).toBe(1);
  await openingRetry.click();
  await expect.poll(() => openings).toBe(2);
  await expect(openingRetry).toHaveCount(0);
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('My unsent answer');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  // Native presentation fullscreen must move the same portal, including a pending request.
  const workspace = await page.getByTestId('pbl-v3-workspace').elementHandle();
  const streamsBeforeFullscreen = streamRequests;
  const opensBeforeFullscreen = openRequests;
  let releaseChat!: () => void;
  chatGate = new Promise<void>((resolve) => (releaseChat = resolve));
  failChatAck = true;
  const chatStarted = new Promise<void>((resolve) => (chatEntered = resolve));
  await page.screenshot({ path: 'test-results/pbl-v3-before-send.png' });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await chatStarted;
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('');
  // The temporary learner bubble precedes the waiting Agent before HTTP acknowledges.
  const pendingUser = page.getByText('My unsent answer', { exact: true });
  await expect(pendingUser).toHaveCount(1);
  const waitingTurn = page
    .getByTestId('pbl-agent-turn')
    .filter({ has: page.getByTestId('workbench-waiting-bar') });
  expect(
    await pendingUser.evaluate(
      (el) =>
        !!(
          el.compareDocumentPosition(
            document.querySelector('[data-testid="pbl-agent-turn"][data-status="running"]')!,
          ) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
    ),
  ).toBe(true);
  await expect(waitingTurn).toHaveCount(1);
  await page.screenshot({ path: 'test-results/pbl-v3-after-send.png' });
  // SSE can confirm persistence while the HTTP response remains held.
  publishLearning();
  await expect(pendingUser).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => JSON.parse(sessionStorage.getItem(`maic:pbl-draft:v1:${id}:ui`)!).pendingMessage,
        view.id,
      ),
    )
    .toBeUndefined();
  await expect(
    page.locator('[data-testid="pbl-pending-action"][data-action="chat"]'),
  ).toBeVisible();
  await page.getByTestId('pbl-v3-entry').evaluate((el) => el.requestFullscreen());
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await expect(page.getByTestId('pbl-v3-workspace')).toBeVisible();
  expect(
    await workspace!.evaluate(
      (el) => el === document.querySelector('[data-testid="pbl-v3-workspace"]'),
    ),
  ).toBe(true);
  await expect(
    page.locator('[data-testid="pbl-pending-action"][data-action="chat"]'),
  ).toBeVisible();
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  expect(
    await workspace!.evaluate(
      (el) => el === document.querySelector('[data-testid="pbl-v3-workspace"]'),
    ),
  ).toBe(true);
  await expect(
    page.locator('[data-testid="pbl-pending-action"][data-action="chat"]'),
  ).toBeVisible();
  expect(streamRequests).toBe(streamsBeforeFullscreen);
  expect(openRequests).toBe(opensBeforeFullscreen);
  // Acknowledged text must not return to the draft if the learner leaves before
  // the held HTTP acknowledgement fails.
  await page.getByRole('button', { name: 'Back to project overview', exact: true }).click();
  await page.getByTestId('scene-title').filter({ hasText: 'Course overview' }).click();
  await expect(page.getByTestId('pbl-v3-workspace')).toHaveCount(0);
  const failedChat = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().postDataJSON()?.command?.type === 'chat' &&
      response.status() === 503,
  );
  releaseChat();
  await failedChat;
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.locator('[data-testid="pbl-pending-action"][data-action="chat"]')).toHaveCount(
    0,
  );
  await expect(pendingUser).toHaveCount(1);
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('');
  // A full reload before server acceptance recovers the text without replaying
  // the POST. A later SSE confirmation removes only the recovered submission.
  await page.getByLabel('Your message', { exact: true }).fill('Recover my pending message');
  delayChatAcceptance = true;
  chatGate = new Promise<void>((resolve) => (releaseChat = resolve));
  const delayedChat = new Promise<void>((resolve) => (chatEntered = resolve));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await delayedChat;
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('');
  const beforeReload = chatRequests;
  await page.reload();
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue(
    'Recover my pending message',
  );
  expect(chatRequests).toBe(beforeReload);
  releaseChat();
  await expect
    .poll(() =>
      view.conversation!.some((entry) =>
        entry.parts.some(
          (part) => part.kind === 'text' && part.text === 'Recover my pending message',
        ),
      ),
    )
    .toBe(true);
  publishLearning();
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('');
  await expect(page.getByText('Recover my pending message', { exact: true })).toHaveCount(1);
  // A failed send must be visible alongside newer typing before another send
  // replaces its pending record. This request never reaches server acceptance.
  await page.getByLabel('Your message', { exact: true }).fill('Failed original explanation');
  rejectChat = true;
  chatGate = new Promise<void>((resolve) => (releaseChat = resolve));
  const rejectedChat = new Promise<void>((resolve) => (chatEntered = resolve));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await rejectedChat;
  await page.getByLabel('Your message', { exact: true }).fill('Newer unsent explanation');
  releaseChat();
  const recoveredText = 'Failed original explanation\n\nNewer unsent explanation';
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue(recoveredText);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('');
  await expect(page.getByText(recoveredText, { exact: true })).toHaveCount(1);
  await expect(page.locator('[data-testid="pbl-pending-action"][data-action="chat"]')).toHaveCount(
    0,
  );
  // The current milestone is available even before the decision step.
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(details.getByTestId('pbl-current-milestone-summary')).toContainText(
    'Implement a greeting',
  );
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  const originalStage = view.stage;
  const enterDecisions = task.getByTestId('pbl-advance-bar').getByRole('button', {
    name: 'Continue to Make your decisions',
    exact: true,
  });
  await expect(enterDecisions).toHaveCount(0);
  view.actions = ['chat', 'next'];
  view.conversation![1]!.currentStage = true;
  view.conversation![1]!.parts.push({
    kind: 'tool',
    id: 'completion',
    action: 'complete',
    status: 'succeeded',
  });
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(enterDecisions).toBeVisible();
  await expect(page.getByTestId('pbl-completion-handoff')).toHaveText(
    'This step is ready. The “Continue to Make your decisions” button is now available.',
  );
  await expect(enterDecisions).toHaveAttribute('data-state', 'ready');
  await expect(enterDecisions).toBeEnabled();
  const readyGradient = () => enterDecisions.evaluate((el) => getComputedStyle(el).backgroundImage);
  const initialGradient = await readyGradient();
  expect(initialGradient).toContain('linear-gradient');
  await page.getByRole('button', { name: 'Switch color theme', exact: true }).click();
  await expect.poll(readyGradient).not.toBe(initialGradient);
  expect(await readyGradient()).toContain('linear-gradient');
  await page.getByRole('button', { name: 'Switch color theme', exact: true }).click();
  await expect.poll(readyGradient).toBe(initialGradient);
  await page.getByLabel('Your message', { exact: true }).fill('What should I do next?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(enterDecisions).toBeVisible();
  await enterDecisions.click();
  await expect.poll(() => advances).toBe(1);
  await expect.poll(() => openings).toBe(3);
  await expect(task.getByText('2/7', { exact: true })).toBeVisible();
  await expect(enterDecisions).toHaveCount(0);
  const composerBefore = await page.getByLabel('Your message', { exact: true }).boundingBox();
  const taskTrigger = task.getByRole('button', { name: 'Current task', exact: true });
  await expect(taskTrigger.getByText('Current task', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Current task', exact: true }).click();
  await expect(details.getByText('Where will tasks live?')).toBeVisible();
  await expect(taskTrigger).toHaveAttribute('aria-expanded', 'true');
  expect(await details.evaluate((el) => getComputedStyle(el).animationName)).toBe('pbl-task-open');
  await expect
    .poll(() =>
      details.evaluate((el) =>
        el.getAnimations().some((animation) => animation.playState === 'running'),
      ),
    )
    .toBe(false);
  const drawerBox = await details.boundingBox();
  const triggerBox = await taskTrigger.boundingBox();
  expect(drawerBox!.y + drawerBox!.height).toBeLessThanOrEqual(triggerBox!.y);
  expect(advances).toBe(1);
  await details.getByRole('button', { name: 'Close task details' }).click();
  await expect(taskTrigger).toBeFocused();
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(details.getByText('Where will tasks live?')).toBeVisible();
  let releaseDecision!: () => void;
  decisionGate = new Promise<void>((resolve) => {
    releaseDecision = resolve;
  });
  const decisionStarted = new Promise<void>((resolve) => {
    decisionEntered = resolve;
  });
  const choice = details.getByRole('button', { name: 'A Python list', exact: true });
  await choice.click();
  await decisionStarted;
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await expect(choice).toHaveAttribute('aria-busy', 'true');
  await expect(
    page.getByTestId('pbl-pending-action').filter({ hasText: 'Submitting decision…' }),
  ).toBeVisible();
  await expect(task.getByText('2/7', { exact: true })).toBeVisible();
  releaseDecision();
  await expect(choice).toHaveAttribute('aria-pressed', 'false');
  await expect(choice).toBeEnabled();
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await expect(choice).toHaveAttribute('aria-busy', 'false');
  await expect(choice).toBeDisabled();
  await expect(details.getByText('Submitted', { exact: true })).toBeVisible();

  await expect(details.getByRole('listitem')).toHaveCount(0);
  expect((await page.getByLabel('Your message', { exact: true }).boundingBox())?.y).toBe(
    composerBefore?.y,
  );
  await details.getByRole('button', { name: 'Close task details' }).press('Escape');
  await expect(details).toHaveCount(0);
  await expect(task.getByRole('button', { name: /^Current task$/ })).toBeFocused();
  // Production uses OpenPBL's current-task header and contextual sections, not repeated goals.
  const originalTask = view.task;
  view.stage = {
    kind: 'produce',
    agent: 'planner',
    writes: 'plan',
    reviewRequired: true,
    studentActions: ['chat', 'edit', 'next'],
  } as LearningView['stage'];
  view.role = 'planner';
  view.state.position.stageIndex = 2;
  view.task = { title: 'Add the first task', goal: 'Add the first task' };
  view.decisions = [];
  view.decisionSummary = [{ id: 'storage', prompt: 'Task storage', choice: 'A Python list' }];
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(details.getByRole('heading', { name: 'Current task', exact: true })).toBeVisible();
  await expect(details.getByText('Add the first task', { exact: true })).toHaveCount(0);
  await expect(
    details.getByRole('heading', { name: 'Confirmed decisions', exact: true }),
  ).toBeVisible();
  await expect(details.getByText('A Python list', { exact: true })).toBeVisible();
  await expect(details.getByRole('heading', { name: 'Plan output', exact: true })).toBeVisible();
  await expect(
    details.getByText(/The plan is saved in PLAN\.md.*accepts the version saved there/),
  ).toBeVisible();
  await details.getByRole('button', { name: 'Close task details' }).click({ timeout: 7000 });
  await expect(details).toHaveCount(0);
  view.actions = ['chat', 'edit'];
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  // Real Markdown links open the IDE file and range, including from a hidden pane.
  view.files = ['PLAN.md', 'src/main.py'];
  view.conversation!.push({
    id: 'file-review',
    speaker: 'coder',
    parts: [
      {
        kind: 'text',
        id: 'file-review-text',
        text: 'Review [src/main.py:30–32](#pbl-file=src%2Fmain.py&line=30&end=32), then [PLAN.md:1–2](#pbl-file=PLAN.md&line=1&end=2). [Unavailable](#pbl-file=private%2Frubric.md).',
      },
    ],
  });
  view.revision++;
  publishLearning();
  const originalUrl = page.url();
  const fileLink = page.getByRole('link', { name: 'src/main.py:30–32', exact: true });
  await expect(fileLink).toBeVisible();
  await page.getByRole('button', { name: 'Toggle code workspace', exact: true }).click();
  await fileLink.click();
  await expect(page.getByRole('tab', { name: 'main.py', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('line_30');
  await expect(page.locator('.pbl-change-added').first()).toBeVisible();
  await expect(page.locator('.pbl-change-gutter-added').first()).toBeVisible();
  expect(await page.locator('.monaco-editor .selected-text').count()).toBeGreaterThan(0);
  await page.getByTestId('pbl-ide').screenshot({ path: 'test-results/pbl-v3-file-reference.png' });
  // A consumed file-link selection must not replay when Monaco mounts again.
  await page.keyboard.press('ArrowRight');
  await page.getByRole('tab', { name: 'PLAN.md', exact: true }).click();
  await page.getByRole('tab', { name: 'main.py', exact: true }).click();
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('line_1');
  await expect(page.locator('.monaco-editor .selected-text')).toHaveCount(0);
  await fileLink.click();
  await expect(page.locator('.monaco-editor .selected-text').first()).toBeVisible();

  await page.getByRole('link', { name: 'Unavailable', exact: true }).click();
  expect(page.url()).toBe(originalUrl);
  await expect(page.getByRole('tab', { name: 'main.py', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('link', { name: 'PLAN.md:1–2', exact: true }).click();
  const planEditor = page.locator('.monaco-editor textarea').first();
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Greeting plan');
  await expect(planEditor).toBeEditable();
  await page.locator('.monaco-editor .view-lines .view-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('My unsaved plan across scenes');
  await expect(page.locator('.monaco-editor .view-lines')).toContainText(
    'My unsaved plan across scenes',
  );
  const draftText = await page.locator('.monaco-editor .view-lines').textContent();
  await expect(
    page.getByRole('button', { name: 'Save failed · Retry', exact: true }),
  ).toBeVisible();
  const beforeDraftReturn = openings;
  view.needsOpening = true;
  if (
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).isVisible()
  )
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).click();
  await page.getByTestId('scene-title').filter({ hasText: 'Course overview' }).click();
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.locator('.monaco-editor .view-lines')).toHaveText(draftText!);
  expect(openings).toBe(beforeDraftReturn);
  view.needsOpening = false;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Discard changes and reload', exact: true }).click();
  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Greeting plan');
  view.stage = originalStage;
  view.role = 'discussion';
  view.task = originalTask;
  view.decisionSummary = [];
  view.actions = ['chat'];
  view.decisions = [];
  view.state.milestones[0]!.status = 'completed';
  view.state.position = { milestoneIndex: 1, milestoneId: 'normalize', stageIndex: 2 };
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(task.getByText('3/7', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Learning path', exact: true }).click();
  await expect(milestoneMenu.locator('li[data-state="done"]')).toContainText(
    'Implement a greeting',
  );
  await expect(milestoneMenu.locator('li[data-state="active"]')).toContainText(
    'Extend the greeting',
  );
  await page.keyboard.press('Escape');
  view.state.milestones[0]!.status = 'active';

  view.state.position = { milestoneIndex: 0, milestoneId: 'greeting', stageIndex: 0 };
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(task.getByText('1/7', { exact: true })).toBeVisible();
  const conversation = page.getByRole('log', { name: 'Learning conversation' });
  await expect(conversation.getByText('Discussion', { exact: true })).toBeVisible();
  // Real component behavior: pre-token wait, thinking, ordered tool group, then prose.
  const finished = view.conversation![1]!;
  finished.status = 'running';
  const originalParts = finished.parts;
  finished.parts = [];
  view.busy = true;
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  await expect(conversation.getByTestId('workbench-thinking-bar')).toHaveCount(0);
  finished.parts = [
    {
      kind: 'thinking',
      id: 'thought',
      text: 'Inspect the input.\nConsider the return value.',
      streaming: true,
      startedAt: 1000,
    },
  ];
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  const thinking = conversation.getByTestId('workbench-thinking-bar');
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(0);
  await expect(thinking).toHaveAttribute('data-streaming', 'true');
  await expect(thinking.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
  await expect(thinking.getByRole('button')).toBeEnabled();
  await expect(thinking.getByRole('button')).toHaveAccessibleName('Thinking…');
  await expect(thinking.locator('pre')).toHaveCount(0);
  await thinking.getByRole('button').click();
  await expect(thinking.locator('pre')).toContainText(
    'Inspect the input.\nConsider the return value.',
  );
  finished.parts = [
    {
      kind: 'thinking',
      id: 'thought',
      text: 'Inspect the input.\nConsider the return value and output.',
      headline: { text: 'Return values', locale: 'en-US' },
      streaming: false,
      startedAt: 1000,
      endedAt: 3000,
    },
    {
      kind: 'tool',
      id: 'read',
      action: 'read',
      status: 'running',
      args: { path: 'src/main.py' },
      progress: { kind: 'read', text: 'Reading the full file', percent: 50, data: { lines: 60 } },
      startedAt: 3000,
    },
    {
      kind: 'tool',
      id: 'write',
      action: 'write',
      status: 'running',
      args: { path: 'src/main.py', text: 'return greeting' },
      startedAt: 4000,
    },
  ];
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(thinking.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
  await expect(thinking.locator('pre')).toContainText('Consider the return value and output.');
  await expect(thinking).not.toHaveAttribute('data-streaming', 'true');
  await thinking.getByRole('button').click();
  const tools = conversation.getByTestId('workbench-tool-group');
  await expect(thinking.getByRole('button')).toHaveAccessibleName(
    /Thought for 2\.0s\s*Return values/,
  );
  await expect(tools).toBeVisible();
  await expect(tools.getByTestId('workbench-tool-card')).toHaveCount(2);
  await tools.getByTestId('workbench-tool-card').first().getByRole('button').click();
  await expect(tools.locator('pre').first()).toContainText('src/main.py');
  await expect(tools.getByText('Reading the full file', { exact: true })).toBeVisible();
  await expect(tools.locator('pre').last()).toContainText('60');
  for (const part of finished.parts)
    if (part.kind === 'tool') {
      part.status = 'succeeded';
      part.endedAt = 5000;
      if (part.id === 'read') {
        part.result =
          Array.from({ length: 55 }, (_, index) => `Line ${index + 1}`).join('\n') +
          '\n<img src=x onerror="window.toolPayloadExecuted=true">';
        part.display = { received: 'Complete structured display', nested: { count: 55 } };
      }
    }
  // Completed tools do not mean the Agent turn is finished. Keep a live tail
  // while the next model response is pending, preserving the earlier output.
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  await expect(tools).toHaveAttribute('data-open', 'false');
  await tools.getByRole('button', { name: '2 tool calls · Completed' }).click();
  await tools.getByTestId('workbench-tool-card').first().getByRole('button').click();
  await expect(tools.locator('[data-scroll="true"]')).toContainText('Line 55');
  await expect(tools.getByText('Complete structured display', { exact: false })).toBeVisible();
  await expect(tools.locator('img')).toHaveCount(0);
  finished.parts.push(...originalParts);
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByText('Where does the value go?', { exact: true })).toBeVisible();
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  // Queued work still needs an indicator when all projected turns are settled.
  finished.status = 'succeeded';
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  finished.status = 'succeeded';
  view.busy = false;
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(0);
  await expect(conversation.getByText('Where does the value go?', { exact: true })).toBeVisible();
  // A manually reopened completed group stays open across subsequent snapshots.
  await expect(tools).toHaveAttribute('data-open', 'true');
  const toolGroupToggle = tools.getByRole('button', {
    name: '2 tool calls · Completed',
    exact: true,
  });
  const firstToolToggle = tools.getByTestId('workbench-tool-card').first().getByRole('button');
  await expect(firstToolToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(tools.locator('pre').first()).toContainText('src/main.py');
  await firstToolToggle.press('Enter');
  await expect(firstToolToggle).toHaveAttribute('aria-expanded', 'false');
  await toolGroupToggle.click();
  await expect(tools).toHaveAttribute('data-open', 'false');
  await expect(tools.getByTestId('workbench-tool-card')).toHaveCount(0);
  finished.status = 'running';
  view.busy = true;
  view.conversation![1]!.parts.push({
    kind: 'text',
    id: 'streaming',
    text: 'A partial explanation',
    streaming: true,
  });
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByText('A partial explanation', { exact: true })).toHaveCount(1);
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  const partial = view.conversation![1]!.parts.at(-1)!;
  if (partial.kind === 'text') {
    partial.text = 'A completed explanation';
    partial.streaming = false;
  }
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByText('A completed explanation', { exact: true })).toHaveCount(1);
  await expect(conversation.getByText('A partial explanation', { exact: true })).toHaveCount(0);
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(1);
  finished.status = 'cancelled';
  view.busy = false;
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByRole('status')).toContainText('This teaching turn was cancelled.');
  await expect(conversation.getByTestId('workbench-waiting-bar')).toHaveCount(0);
  finished.status = 'failed';
  finished.failure = 'timeout';
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(conversation.getByRole('status')).toContainText(
    'The teaching response timed out. You can retry this turn.',
  );
  await expect(conversation.getByText('A completed explanation', { exact: true })).toBeVisible();
  finished.status = 'succeeded';
  delete finished.failure;
  view.activitySequence++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(thinking.getByRole('button')).toBeEnabled();
  await expect(thinking.getByRole('button')).toHaveAttribute('aria-expanded', 'false');

  // A new learner send follows its answer, as in Pro. Output alone never reclaims reading.
  const requestsBeforeLongReply = chatRequests;
  await page.getByLabel('Your message', { exact: true }).fill('Please explain this in detail.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => chatRequests).toBe(requestsBeforeLongReply + 1);
  await expect(
    conversation.getByText('Please explain this in detail.', { exact: true }),
  ).toBeVisible();
  const scrollArea = conversation.locator(':scope > div').first();
  const belowButton = conversation.getByTestId('pbl-conversation-scroll-button');
  const previousEntries = [...view.conversation!];
  const longReply = {
    id: 'long-streaming-reply',
    speaker: 'discussion' as const,
    status: 'running' as 'running' | 'succeeded',
    parts: [{ kind: 'text' as const, id: 'long-text', text: 'A new explanation', streaming: true }],
  };
  view.conversation!.push(longReply);
  view.busy = true;
  view.activitySequence++;
  await publishLearning();
  const longTurn = conversation.locator('[data-turn-id="long-streaming-reply"]');
  await expect(longTurn).toBeVisible();
  longReply.parts[0]!.text = Array.from(
    { length: 35 },
    (_, i) => `Paragraph ${i}: an explanation that grows while you read.\n\n`,
  ).join('');
  view.activitySequence++;
  await publishLearning();
  const distance = () =>
    scrollArea.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const settleScroll = () =>
    scrollArea.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(belowButton).toHaveCount(0);
  const pinned = await scrollArea.evaluate((el) => el.scrollTop);
  longReply.parts[0]!.text += '\n\n' + 'More content below the viewport.\n\n'.repeat(25);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('More content below the viewport.');
  await expect.poll(distance).toBeLessThanOrEqual(1);
  expect(await scrollArea.evaluate((el) => el.scrollTop)).toBeGreaterThan(pinned);
  await conversation.screenshot({ path: 'test-results/pbl-follow-tail.png' });

  await scrollArea.hover();
  const following = await scrollArea.evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, -180);
  await expect.poll(() => scrollArea.evaluate((el) => el.scrollTop)).toBeLessThan(following - 30);
  const reading = await scrollArea.evaluate((el) => el.scrollTop);
  longReply.parts[0]!.text += '\n\nStill generating.\n\n'.repeat(10);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('Still generating.');
  await settleScroll();
  expect(await scrollArea.evaluate((el) => el.scrollTop)).toBeCloseTo(reading, 0);
  await expect(belowButton).toHaveAttribute('data-generating', 'true');

  // Downward reading outside Pro's near-bottom tolerance remains paused.
  await page.mouse.wheel(0, (await distance()) - 100);
  await expect.poll(distance).toBeCloseTo(100, 0);
  const nearTail = await scrollArea.evaluate((el) => el.scrollTop);
  longReply.parts[0]!.text += '\n\nMore output while reading near the tail.\n\n'.repeat(12);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('More output while reading near the tail.');
  await settleScroll();
  expect(await scrollArea.evaluate((el) => el.scrollTop)).toBeCloseTo(nearTail, 0);
  await conversation.screenshot({ path: 'test-results/pbl-manual-reading.png' });

  // Pro's shared near-bottom tolerance resumes following without a button click.
  await page.mouse.wheel(0, (await distance()) - 30);
  await expect.poll(distance).toBeCloseTo(30, 0);
  await settleScroll();
  longReply.parts[0]!.text += '\n\nFollowing near the tail.\n\n'.repeat(10);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('Following near the tail.');
  await expect.poll(distance).toBeLessThanOrEqual(8);
  await expect(belowButton).toHaveCount(0);

  // Returning all the way to the bottom also restores following during output.
  await page.mouse.wheel(0, -180);
  await expect.poll(distance).toBeGreaterThan(100);
  await page.mouse.wheel(0, 100000);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await settleScroll();
  longReply.parts[0]!.text += '\n\nFollowing after manual return to bottom.\n\n'.repeat(10);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('Following after manual return to bottom.');
  await expect.poll(distance).toBeLessThanOrEqual(8);

  // Native keyboard scrolling has the same priority as wheel input.
  await scrollArea.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => scrollArea.evaluate((el) => el.scrollTop)).toBe(0);
  longReply.parts[0]!.text += '\n\nKeyboard reading.\n\n'.repeat(10);
  view.activitySequence++;
  await publishLearning();
  await expect(longTurn).toContainText('Keyboard reading.');
  await settleScroll();
  expect(await scrollArea.evaluate((el) => el.scrollTop)).toBe(0);
  await belowButton.click();
  longReply.status = 'succeeded';
  longReply.parts[0]!.streaming = false;
  view.busy = false;
  view.activitySequence++;
  await publishLearning();
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(belowButton).toHaveCount(0);
  view.conversation = previousEntries;
  view.activitySequence++;
  await publishLearning();

  await expect(page.locator('.monaco-editor .view-lines')).toContainText('Greeting plan');
  await page.getByLabel('Your message', { exact: true }).fill('My draft answer');
  if (
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).isVisible()
  )
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Expand to fullscreen workspace', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Exit fullscreen workspace' })).toBeVisible();
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('My draft answer');
  await page.getByTestId('pbl-v3-frame').evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.screenshot({ path: 'test-results/pbl-v3-conversation.png' });
  await page.getByRole('button', { name: 'Exit fullscreen workspace' }).click();
  await page.getByRole('button', { name: 'Toggle code workspace', exact: true }).click();
  if (
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).isVisible()
  )
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).click();
  await page.getByTestId('scene-title').filter({ hasText: 'Course overview' }).click();
  await expect(page.getByTestId('pbl-v3-workspace')).toHaveCount(0);
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.getByText('Return sends a value to the caller.')).toBeVisible();
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('My draft answer');
  await expect(
    page.getByRole('button', { name: 'Toggle code workspace', exact: true }),
  ).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  // The host may select its first scene on reload; select the same installed PBL again.
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(page.getByText('Return sends a value to the caller.')).toBeVisible();
  await expect(page.getByTestId('workbench-thinking-bar').getByRole('button')).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(page.getByTestId('workbench-tool-group')).toHaveAttribute('data-open', 'false');
  await expect(page.getByTestId('workbench-waiting-bar')).toHaveCount(0);
  await expect(page.getByLabel('Your message', { exact: true })).toHaveValue('My draft answer');
  // The test control and verdict stay outside the drawer. Execution is not
  // progression: automatic collection must first save the server verdict.
  view.stage = {
    kind: 'check',
    checker: 'tests',
    studentActions: ['chat', 'evaluate', 'next'],
  } as LearningView['stage'];
  view.state.position.stageIndex = 4;
  view.role = 'mentor';
  view.actions = ['chat', 'evaluate'];
  view.evaluation = null;
  view.state.collected.greeting!.tests = null;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  const summary = page.getByTestId('pbl-test-summary');
  const runTests = task.getByRole('button', { name: 'Run tests', exact: true });
  await expect(details).toHaveCount(0);
  await expect(summary).toHaveAttribute('data-state', 'idle');
  await expect(runTests).toBeEnabled();
  await page.mouse.move(0, 0);
  // Running an assessment is a local action. The stage advance keeps its distinct gradient.
  await expect(runTests).toHaveAttribute('data-state', 'ready');
  await expect(runTests).toHaveCSS('background-image', 'none');
  let releaseEvaluate = () => {};
  evaluateGate = new Promise<void>((resolve) => {
    releaseEvaluate = resolve;
  });
  const evaluateStarted = new Promise<void>((resolve) => {
    evaluateEntered = resolve;
  });
  await runTests.click();
  await evaluateStarted;
  expect(view.evaluation).toBeNull();
  await expect(summary).toHaveAttribute('data-state', 'running');
  await expect(summary).toHaveAttribute('aria-busy', 'true');
  await expect(summary.locator('.animate-spin')).toHaveCount(1);
  await expect(task.getByRole('button', { name: 'Running tests…', exact: true })).toBeDisabled();
  releaseEvaluate();
  await expect.poll(() => testRun).toBe(1);
  await expect(summary).toHaveAttribute('data-state', 'running');
  await expect(summary.locator('.animate-spin')).toHaveCount(1);
  await expect(task.getByRole('button', { name: 'Running tests…', exact: true })).toBeDisabled();
  await expect(details).toHaveCount(0);
  await expect(page.getByText('PRIVATE DRIVER OUTPUT', { exact: true })).toHaveCount(0);
  view.evaluation!.state = 'exited';
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect.poll(() => collections).toBe(1);
  const retryResult = task.getByRole('button', { name: 'Retry getting results', exact: true });
  await expect(retryResult).toBeEnabled();
  await expect(summary).toHaveAttribute('data-state', 'unavailable');
  expect(collections).toBe(1); // Failed collection cannot create an automatic retry loop.
  let releaseCollect = () => {};
  collectGate = new Promise<void>((resolve) => {
    releaseCollect = resolve;
  });
  const collectStarted = new Promise<void>((resolve) => {
    collectEntered = resolve;
  });
  await retryResult.click();
  await collectStarted;
  await expect(summary).toHaveAttribute('data-state', 'collecting');
  await expect(summary.locator('.animate-spin')).toHaveCount(1);
  releaseCollect();
  await expect(summary).toHaveAttribute('data-state', 'failed');
  await expect(summary).toHaveAttribute('aria-busy', 'false');
  await expect(summary.locator('.animate-spin')).toHaveCount(0);
  await expect(summary).toContainText('1/2 passed');
  await expect(task.getByRole('button', { name: 'Continue to Quiz', exact: true })).toHaveCount(0);
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(page.getByTestId('pbl-test-details')).toHaveAttribute('data-state', 'failed');
  await expect(
    details.getByText('Add one task: Output did not satisfy the contract', { exact: true }),
  ).toBeVisible();
  await expect(details.getByRole('listitem')).toHaveCount(2);
  await expect(details.getByText('PRIVATE STDERR', { exact: true })).toHaveCount(0);
  view.state.collected.greeting!.tests!.failureKind = 'compile';
  view.state.collected.greeting!.tests!.publicDiagnostics!.kind = 'compile';
  view.state.collected.greeting!.tests!.publicDiagnostics!.locations = [
    { file: 'src/Greeting.java', line: 7, code: 'cannot_find_symbol' },
  ];
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(details).toHaveCount(0);
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(details.getByTestId('pbl-test-locations')).toContainText('src/Greeting.java:7');
  await expect(details.getByTestId('pbl-test-locations')).toContainText('Symbol not found');
  await expect(summary).toContainText('Code could not compile');
  view.evaluation = {
    id: 'repair-build',
    state: 'running',
    purpose: 'compile',
    stdout: '',
    stderr: '',
  };
  view.busy = true;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(summary).toContainText('Build / check syntax');
  await expect(summary).not.toContainText('Running tests');
  await expect(summary.locator('.animate-spin')).toHaveCount(1);
  view.evaluation = null;
  view.busy = false;
  view.revision++;
  await page.getByRole('button', { name: 'Refresh progress', exact: true }).click();
  await expect(details).toHaveCount(0);
  await runTests.click();
  await expect(summary).toHaveAttribute('data-state', 'running');
  // Refresh/reopen during a completed run must still collect it automatically.
  view.evaluation!.state = 'exited';
  view.revision++;
  await page.reload();
  await page.getByTestId('scene-title').filter({ hasText: 'Practice project' }).click();
  await page.getByRole('button', { name: 'Continue Project', exact: true }).click();
  await expect(summary).toHaveAttribute('data-state', 'passed');
  await expect(summary).toContainText('2/2 passed');
  await expect(details).toHaveCount(0);
  const enterQuiz = task.getByRole('button', {
    name: 'Continue to Quiz',
    exact: true,
  });
  await expect(enterQuiz).toBeEnabled();
  await page.mouse.move(0, 0);
  await expect(enterQuiz).toHaveCSS('background-image', initialGradient);
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(page.getByTestId('pbl-test-details')).toHaveAttribute('data-state', 'passed');
  await expect(details.getByRole('listitem')).toHaveCount(2);
  await details.getByRole('button', { name: 'Close task details' }).click({ timeout: 7000 });
  await enterQuiz.click();
  await expect(task.getByText('6/7', { exact: true })).toBeVisible();
  await expect(summary).toHaveCount(0);

  await page.setViewportSize({ width: 850, height: 480 });
  if (
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).isVisible()
  )
    await page.getByRole('button', { name: 'Exit fullscreen workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Expand to fullscreen workspace', exact: true }).click();
  await expect(page.getByLabel('Your message', { exact: true })).toBeInViewport();
  await task.getByRole('button', { name: /^Current task$/ }).click();
  await expect(details.getByRole('button', { name: 'Close task details' })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(task.getByRole('button', { name: /^Current task$/ })).toBeFocused();
  const splitSize = await page.getByTestId('pbl-workbench-split').evaluate((el) => ({
    height: el.clientHeight,
    contents: el.firstElementChild!.getBoundingClientRect().height,
  }));
  expect(splitSize.contents).toBeLessThanOrEqual(splitSize.height + 1);
  await page.getByTestId('pbl-v3-frame').evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect
    .poll(() =>
      page.getByTestId('pbl-v3-workspace').evaluate((el) => el.scrollWidth - el.clientWidth),
    )
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'test-results/pbl-v3-conversation-compact-desktop.png' });
  await page.getByRole('button', { name: 'Exit fullscreen workspace' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('note')).toHaveText(
    'Preview is not available on phones. Open this project on a computer to try it.',
  );
  await expect(page.getByTestId('pbl-workspace-frame')).not.toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Expand to fullscreen workspace', exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: 'test-results/pbl-v3-conversation-phone-gate.png' });
});
