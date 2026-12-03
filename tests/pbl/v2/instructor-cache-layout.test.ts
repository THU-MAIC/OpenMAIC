import { describe, expect, it } from 'vitest';

import {
  buildHistoryMessagesForInstructor,
  buildInstructorPrompt,
  HISTORY_KEEP_RECENT,
  HISTORY_WINDOW_STEP,
  stableHistoryStart,
  type InstructorPhase,
} from '@/lib/pbl/v2/agents/instructor';
import type { PBLChatMessage, PBLMilestone, PBLProjectV2 } from '@/lib/pbl/v2/types';

/**
 * Prefix-cache layout contract for the PBL v2 Instructor prompt.
 *
 * Platform rules, tier guidance, course facts and phase guidance are ordered
 * by scope. Moving between ordinary tasks in the same teaching context should
 * change only the host-state tail, which also follows tool results.
 */

const now = '2026-05-29T00:00:00.000Z';

function milestone(
  args: Partial<PBLMilestone> & Pick<PBLMilestone, 'id' | 'title' | 'order'>,
): PBLMilestone {
  return {
    status: 'locked',
    description: '',
    microtasks: [],
    documents: [],
    ...args,
  } satisfies PBLMilestone;
}

function makeProject(
  overrides: {
    title?: string;
    description?: string;
    language?: string;
    instructorPrompt?: string;
    scenario?: PBLProjectV2['scenario'];
  } = {},
): PBLProjectV2 {
  return {
    uiPhase: 'workspace',
    title: overrides.title ?? 'Build a HashMap Playground',
    description:
      overrides.description ??
      'Create a tiny interactive project that lets a learner add, lookup, update, and delete keys while seeing collisions at a beginner-friendly level.',
    learningObjective: 'Learn HashMap operations by building and testing a concrete toy tool.',
    proficiency: 'beginner',
    language: overrides.language ?? 'zh-CN',
    tags: ['hashmap'],
    status: 'active',
    scenario: overrides.scenario,
    roles: [
      {
        id: 'role-i',
        type: 'instructor',
        name: 'Instructor',
        ...(overrides.instructorPrompt ? { systemPrompt: overrides.instructorPrompt } : {}),
      },
    ],
    milestones: [
      milestone({
        id: 'ms-1',
        title: 'Model the core HashMap behavior',
        order: 0,
        status: 'active',
        description: 'Represent the map as buckets and make the basic operations work.',
        briefing: 'Help the learner connect keys, hashes, buckets, and values.',
        completionCriteria:
          'The learner has working behavior and can explain what happens on lookup.',
        microtasks: [
          {
            id: 'mt-1',
            title: 'Sketch buckets',
            description: 'Draw or describe how keys land in buckets before coding.',
            status: 'completed',
            assignee: 'user',
            hints: [],
            order: 0,
          },
          {
            id: 'mt-2',
            title: 'Implement lookup',
            description: 'Use a key to find the right bucket and return the stored value.',
            status: 'in_progress',
            assignee: 'user',
            hints: ['Ask what should happen when the key is missing.'],
            order: 1,
          },
        ],
        documents: [],
      }),
      milestone({
        id: 'ms-2',
        title: 'Wire the interactive demo',
        order: 1,
        status: 'locked',
        description: 'Turn the core operations into a visible playground.',
        briefing: 'Connect each operation to a small learner-visible action.',
        completionCriteria: 'The learner can demonstrate add, lookup, update, and delete.',
        microtasks: [
          {
            id: 'mt-3',
            title: 'Add buttons for each operation',
            description: 'Create controls that trigger each HashMap operation.',
            status: 'todo',
            assignee: 'user',
            hints: ['Start with add and lookup before delete.'],
            order: 0,
          },
        ],
        documents: [],
      }),
    ],
    submissions: [],
    evaluations: [],
    threads: [{ agentId: 'role-i', messages: [] }],
    engagementEvents: [],
    createdAt: now,
    updatedAt: now,
  };
}

function promptFor(
  project: PBLProjectV2,
  milestoneId: string,
  microtaskId: string,
  phase: InstructorPhase,
) {
  const milestone = project.milestones.find((m) => m.id === milestoneId)!;
  const microtask = milestone.microtasks.find((t) => t.id === microtaskId)!;
  const instructor = project.roles.find((r) => r.type === 'instructor');
  return buildInstructorPrompt({ project, milestone, microtask, instructor, phase });
}

function systemFor(
  project: PBLProjectV2,
  milestoneId: string,
  microtaskId: string,
  phase: InstructorPhase,
) {
  return promptFor(project, milestoneId, microtaskId, phase).system;
}

function sharedPrefix(a: string, b: string): string {
  let shared = 0;
  while (shared < Math.min(a.length, b.length) && a[shared] === b[shared]) shared += 1;
  return a.slice(0, shared);
}

describe('PBL v2 — Instructor prefix-cache layout', () => {
  it('keeps the system message byte-identical across the tasks of one course', () => {
    const project = makeProject();
    const baseline = systemFor(project, 'ms-1', 'mt-2', 'instructing');

    // Other microtask in the same milestone.
    expect(systemFor(project, 'ms-1', 'mt-1', 'instructing')).toBe(baseline);
    // Other milestone.
    expect(systemFor(project, 'ms-2', 'mt-3', 'instructing')).toBe(baseline);
    // Handoffs to later tasks share one system as well.
    expect(systemFor(project, 'ms-2', 'mt-3', 'setup')).toBe(
      systemFor(project, 'ms-1', 'mt-2', 'setup'),
    );
  });

  it('only differs between phases from the phase block on', () => {
    const project = makeProject();
    const instructing = systemFor(project, 'ms-1', 'mt-2', 'instructing');
    const setup = systemFor(project, 'ms-1', 'mt-2', 'setup');
    const greeting = systemFor(project, 'ms-1', 'mt-2', 'greeting');

    for (const other of [setup, greeting]) {
      const prefix = sharedPrefix(instructing, other);
      // Everything ahead of the phase block is shared: platform, tier, course.
      expect(prefix).toContain('## Project roadmap');
      expect(prefix).toContain('## Hard rules — identity and language');
      expect(prefix.endsWith('## Right now: ')).toBe(true);
    }
    expect(instructing.slice(instructing.indexOf('## Right now: '))).toContain(
      '## Right now: INSTRUCTING phase',
    );
  });

  it('keeps the active task in the host-state tail, not the system prefix', () => {
    const project = makeProject();
    const promo = promptFor(project, 'ms-1', 'mt-2', 'instructing');

    // Stable material stays in the leading system message.
    expect(promo.system).toContain('## Teaching contract');
    expect(promo.system).toContain('## Hard rules — identity and language');
    expect(promo.system).toContain('## Project\nTitle: Build a HashMap Playground');
    expect(promo.system).toContain('## Project roadmap');
    expect(promo.system).toContain('## Tier discipline — BEGINNER');
    expect(promo.system).toContain('Host-state protocol');
    expect(promo.system).toContain('## Right now: INSTRUCTING phase');

    // Task-dependent material must not live there.
    expect(promo.system).not.toContain('## Current milestone');
    expect(promo.system).not.toContain('## Active microtask');
    expect(promo.system).not.toContain('Implement lookup\nUse a key');

    // ...but it must still reach the model through the state tail.
    const state = Object.values(promo.state).join('\n');
    expect(state).toContain('## Current milestone — Model the core HashMap behavior');
    expect(state).toContain('## Active microtask (2/2) — Implement lookup');
    expect(state).toContain('Ask what should happen when the key is missing.');
    expect(state).toContain('Current location: milestone 1 "Model the core HashMap behavior"');
    expect(state).toContain('ACTIVE-TASK ANCHOR');
    expect(state).not.toContain('## Right now:');
  });

  it('shows the first-task workspace orientation only on first-task openers', () => {
    const project = makeProject();
    const opener = promptFor(project, 'ms-1', 'mt-1', 'greeting');
    expect(opener.system).toContain('First-task workspace orientation');
    expect(opener.system).toContain('left side is the task sidebar');
    expect(Object.values(opener.state).join('\n')).not.toContain(
      'First-task workspace orientation',
    );

    // Neither later tasks nor ordinary teaching turns carry it.
    for (const later of [
      promptFor(project, 'ms-1', 'mt-2', 'greeting'),
      promptFor(project, 'ms-1', 'mt-1', 'instructing'),
    ]) {
      expect(later.system).not.toContain('First-task workspace orientation');
      expect(Object.values(later.state).join('\n')).not.toContain(
        'First-task workspace orientation',
      );
    }
  });

  it('keeps scenario stage instructions last in the system message', () => {
    const project = makeProject({
      scenario: {
        setting: 'A rainy community garden committee meeting.',
        rules: '',
        learnerRole: 'A new volunteer',
        goal: 'Practise proposing a plan',
        characters: [
          {
            name: '林老师',
            persona: '退休教师，说话温和',
            situation: '担心预算不够',
          },
        ],
      } as NonNullable<PBLProjectV2['scenario']>,
    });
    project.milestones[0].scenarioStage = 'prep';
    project.milestones[1].scenarioStage = 'roleplay';
    const promo = promptFor(project, 'ms-1', 'mt-1', 'greeting');

    const awareness = promo.system.indexOf(
      '## Scenario awareness (this project is a role-play scenario)',
    );
    expect(awareness).toBeGreaterThan(promo.system.indexOf('## Right now: GREETING phase'));
    expect(promo.system.indexOf('\n\n---\n\n', awareness)).toBe(-1);
    expect(Object.values(promo.state).join('\n')).not.toContain('## Scenario awareness');
  });

  it('shares platform rules and tier guidance across different courses', () => {
    const a = makeProject();
    const b = makeProject({
      title: '设计一座雨水花园',
      description: 'Plan a rain garden for the school yard.',
      language: 'en-US',
      instructorPrompt: 'You are a patient landscape-design mentor.',
    });
    const prefix = sharedPrefix(
      systemFor(a, 'ms-1', 'mt-2', 'instructing'),
      systemFor(b, 'ms-1', 'mt-2', 'instructing'),
    );
    expect(prefix).toContain('Host-state protocol');
    expect(prefix).toContain('## Teaching contract');
    expect(prefix).toContain('## Tier discipline — BEGINNER');
    // Nothing course-specific may sit in front of the shared guidance.
    expect(prefix).not.toContain('## Project\nTitle:');
    expect(prefix).not.toContain('## Your persona');
    expect(prefix.length).toBeGreaterThan(20000);
  });
});

function thread(length: number, roleAt = (i: number) => (i % 2 ? 'instructor' : 'user')) {
  const messages = Array.from(
    { length },
    (_, i) =>
      ({
        id: `m${i}`,
        roleType: roleAt(i),
        content: `message ${i}`,
        ts: new Date(1000 * i).toISOString(),
      }) as PBLChatMessage,
  );
  return { messages };
}

describe('PBL v2 — Instructor history window', () => {
  it('sends short threads whole', () => {
    for (const length of [0, 1, 2, HISTORY_KEEP_RECENT, HISTORY_KEEP_RECENT + 1]) {
      expect(stableHistoryStart(thread(length).messages)).toBe(0);
      expect(buildHistoryMessagesForInstructor(thread(length))).toHaveLength(length);
    }
  });

  it('never shows fewer recent messages than the previous sliding window did', () => {
    for (let length = 1; length <= 240; length += 1) {
      const t = thread(length);
      const window = buildHistoryMessagesForInstructor(t).map((m) => m.content);
      const previous = t.messages.slice(-HISTORY_KEEP_RECENT).map((m) => m.content);
      expect(window.slice(-previous.length)).toEqual(previous);
      expect(window.length).toBeLessThan(HISTORY_KEEP_RECENT + 2 * HISTORY_WINDOW_STEP);
    }
  });

  it('only appends between block boundaries, so consecutive requests share a prefix', () => {
    let moves = 0;
    let appends = 0;
    for (let length = 1; length < 240; length += 1) {
      const before = buildHistoryMessagesForInstructor(thread(length));
      const after = buildHistoryMessagesForInstructor(thread(length + 1));
      if (after[0].content === before[0].content) {
        expect(after.slice(0, before.length)).toEqual(before);
        appends += 1;
      } else {
        moves += 1;
      }
    }
    // The window start moves once per block instead of once per message.
    expect(moves).toBe(Math.floor((240 - HISTORY_KEEP_RECENT) / HISTORY_WINDOW_STEP));
    expect(appends).toBe(239 - moves);
  });

  it('opens the window on a learner message', () => {
    // Odd indices are learner turns here, so every nominal (even) start has to
    // step back one message.
    const t = thread(100, (i) => (i % 2 ? 'user' : 'instructor'));
    const start = stableHistoryStart(t.messages);
    expect(t.messages[start].roleType).toBe('user');
    expect(buildHistoryMessagesForInstructor(t)[0].role).toBe('user');
    expect(t.messages.length - start).toBeGreaterThanOrEqual(HISTORY_KEEP_RECENT);
  });

  it('stays bounded when a long thread has no learner turns', () => {
    const t = thread(200, () => 'instructor');
    const live = t.messages.length - stableHistoryStart(t.messages);
    expect(live).toBeGreaterThanOrEqual(HISTORY_KEEP_RECENT);
    expect(live).toBeLessThan(HISTORY_KEEP_RECENT + HISTORY_WINDOW_STEP);
  });

  it('retains the learner at the oldest allowed boundary for one final partial block', () => {
    const limit = HISTORY_KEEP_RECENT + 2 * HISTORY_WINDOW_STEP;
    const sparse = thread(limit, (i) => (i === 0 ? 'user' : 'instructor'));
    expect(stableHistoryStart(sparse.messages.slice(0, -1))).toBe(0);
    expect(stableHistoryStart(sparse.messages)).toBe(limit - HISTORY_KEEP_RECENT);
  });

  it('keeps a persisted summary ahead of the live window without recomputing it', () => {
    const t = { ...thread(60), earlierSummary: 'The learner already chose option A.' };
    const [first, ...rest] = buildHistoryMessagesForInstructor(t);
    expect(first).toEqual({
      role: 'system',
      content: '## Earlier conversation memory\nThe learner already chose option A.',
    });
    expect(rest).toHaveLength(60 - stableHistoryStart(t.messages));
  });
});
