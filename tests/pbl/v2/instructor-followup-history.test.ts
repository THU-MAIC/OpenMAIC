import { expect, it } from 'vitest';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';

import { runInstructorTurn } from '@/lib/pbl/v2/agents/instructor';
import type { PBLChatMessage, PBLMicrotask, PBLProjectV2 } from '@/lib/pbl/v2/types';

const now = '2026-06-10T00:00:00.000Z';

function speakingModel() {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        { type: 'text-delta', id: '1', delta: 'Here is what we do next.' },
        { type: 'text-end', id: '1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 0, text: 0, reasoning: 0 },
          },
        },
      ]),
    }),
  });
}

const microtask = (id: string, order: number, status: PBLMicrotask['status']): PBLMicrotask => ({
  id,
  title: id,
  status,
  assignee: 'user',
  hints: [],
  order,
});

const message = (
  id: string,
  roleType: PBLChatMessage['roleType'],
  content: unknown,
): PBLChatMessage => ({ id, agentId: 'role-i', roleType, content: content as string, ts: now });

it('reads the history of the next task opener as text, like the main turn', async () => {
  const project: PBLProjectV2 = {
    uiPhase: 'workspace',
    title: 'Talk it over',
    description: 'A short role play.',
    proficiency: 'intermediate',
    language: 'en-US',
    tags: [],
    status: 'active',
    scenario: {
      setting: 'A cafe.',
      characters: [{ id: 'char-1', name: 'Lin', persona: 'Quiet.' }],
    },
    roles: [{ id: 'role-i', type: 'instructor', name: 'Instructor' }],
    milestones: [
      {
        id: 'ms-0',
        title: 'The conversation',
        order: 0,
        status: 'completed',
        scenarioStage: 'roleplay',
        microtasks: [microtask('mt-0', 0, 'completed')],
        documents: [],
      },
      {
        id: 'ms-1',
        title: 'Wrap up',
        order: 1,
        status: 'active',
        scenarioStage: 'wrapup',
        microtasks: [microtask('mt-1', 0, 'in_progress'), microtask('mt-2', 1, 'todo')],
        documents: [],
      },
    ],
    submissions: [],
    evaluations: [],
    threads: [
      {
        agentId: 'role-i',
        messages: [
          message('m1', 'user', [{ type: 'text', text: 'not a string' }]),
          message('m2', 'user', '  A question.  '),
          message('m3', 'instructor', 'An answer.'),
        ],
      },
    ],
    engagementEvents: [],
    createdAt: now,
    updatedAt: now,
  };
  const model = speakingModel();
  for await (const event of runInstructorTurn({
    project,
    userMessage: '',
    phase: 'setup',
    languageModel: model,
  }))
    void event;

  expect(model.doStreamCalls).toHaveLength(2);
  const learnerTexts = model.doStreamCalls.map(({ prompt }) =>
    prompt.flatMap((m) =>
      m.role === 'user' ? m.content.map((part) => (part.type === 'text' ? part.text : part)) : [],
    ),
  );
  for (const texts of learnerTexts) {
    expect(texts).toContain('A question.');
    expect(texts).not.toContain('not a string');
  }
});
