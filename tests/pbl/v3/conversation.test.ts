import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { supportedLocales } from '@/lib/i18n/locales';
import { defaultLocale } from '@/lib/i18n/types';
vi.mock('server-only', () => ({}));
import {
  projectConversation,
  learningRunFailure,
  boundConversation,
} from '@/lib/server/pbl-v3/conversation';
import {
  mergeConversationHistory,
  markRecoveredTeachingTools,
  thinkingReceipts,
  type LearningConversationEntry,
} from '@/lib/pbl/v3/conversation';
import {
  acknowledgeSilentCompletion,
  completionHandoff,
  narrationSteps,
  visibleThroughCursor,
  pointerAt,
  recoveredReviewSpeech,
  settledBoardCue,
  spokenText,
  suggestedReplies,
} from '@/lib/pbl/v3/narration';
import { reviewQuestions } from '@/lib/server/pbl-v3/review-question';
import { stageSkill } from '@/lib/server/pbl-v3/skills';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { renderTeachingPrompt } from '@/lib/server/pbl-v3/teaching-prompt';
import { isFinalProjectRecap } from '@/lib/server/pbl-v3/stage-progress';
import {
  startOrchestration,
  allowedStudentActions,
} from '@/lib/pbl/v3/domain/orchestration/transition';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';
import type { StageDefinition } from '@/lib/pbl/v3/domain/project/project-schema';
import { createThinkingTimingTracker } from '@/lib/server/pbl-v3/thinking-timing';

const event = (
  id: number,
  type: string,
  data: unknown,
  attempt = type === 'user_message' || type === 'pbl_stage_entered' ? 0 : 1,
): PersistedAgentSessionEvent => ({ id, type, data, attempt, ts: id });
const message = (text: string) => ({
  message: {
    role: 'assistant',
    content: [{ type: 'text', text }],
  },
});
describe('student conversation projection', () => {
  it('links only a single reasoning block to a single later call in the same message', () => {
    const thought = { type: 'thinking', thinking: 'Check this' };
    const call = { type: 'toolCall', name: 'read_file', id: 'file' };
    const end = (id: number, ...content: unknown[]) =>
      event(id, 'message_end', { message: { role: 'assistant', content } });
    const parts = projectConversation(
      [
        end(1, thought, { type: 'text', text: 'First, read the file.' }, call),
        event(2, 'tool_execution_end', { toolCallId: call.id, toolName: call.name }),
        end(3, thought),
        end(4, call),
        end(5, thought, call, { ...call, id: 'other' }),
        end(6, thought, { ...thought }, call),
        end(7, call, thought),
      ],
      'coder',
      false,
    ).flatMap((entry) => entry.parts);
    const cards = parts.filter((part) => part.kind === 'thinking');
    expect(parts.find((part) => part.kind === 'tool')?.id).toBe('tool-1-file');
    expect(cards.map((part) => part.actionTool)).toEqual([
      { id: 'tool-1-file', name: 'read_file' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('marks stage-opening replies and their retries separately from questions and repairs', () => {
    const replies = projectConversation(
      [
        event(1, 'user_message', { pblOpening: true, text: 'Open' }),
        event(2, 'message_end', message('The first plan.')),
        event(3, 'pbl_turn_retried', { pblRetryCommandId: 'retry' }),
        event(4, 'message_end', message('The saved plan.')),
        event(5, 'user_message', { text: 'How does it work?' }),
        event(6, 'message_end', message('Here is an example.')),
        event(7, 'user_message', { pblRepairEvaluationId: 'check' }),
        event(8, 'message_end', message('The saved repair.')),
      ],
      'planner',
      false,
    ).filter((entry) => entry.speaker !== 'user');
    expect(replies.map((entry) => [entry.inputId, !!entry.stageOpening])).toEqual([
      [1, true],
      [1, true],
      [5, false],
      [7, false],
    ]);
  });

  it('keeps exactly the displayed prefix when a fresh question replaces a reply at its late board receipt', () => {
    const frames = [
      event(1, 'user_message', { text: 'Show me the steps.' }),
      event(2, 'message_end', {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'First.' },
            { type: 'toolCall', id: 'draw', name: 'wb_draw_text' },
            { type: 'text', text: 'Next.' },
          ],
        },
      }),
      event(3, 'tool_execution_end', {
        toolCallId: 'draw',
        toolName: 'wb_draw_text',
        result: { details: { committedSeq: 1, lastSeq: 1 } },
      }),
      event(4, 'pbl_turn_paused', {
        inputSeq: 1,
        turnSeq: 1,
        pblInputId: 1,
        pblSupersededCursor: { replyId: 'session:turn-1', partId: 'tool-1-draw' },
      }),
      event(5, 'user_message', { text: 'What does this drawing mean?' }),
    ];
    const entries = projectConversation(frames, 'planner', false);
    const old = entries.find((entry) => entry.id === 'turn-1')!;
    expect(old.parts.map((part) => (part.kind === 'text' ? part.text : part.id))).toEqual([
      'First.',
      'tool-1-draw',
    ]);
    expect(old.pausedByLearner).toBe(true);
    expect(entries.find((entry) => entry.id === 'user-5')?.parts).toMatchObject([
      { text: 'What does this drawing mean?' },
    ]);
  });

  it('keeps the speech after its own board call, including before the execution receipts arrive', () => {
    const message = event(1, 'message_end', {
      pblInputId: 1,
      pblSourceReply: 'turn-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'a', name: 'wb_draw_text' },
          { type: 'text', text: 'About A.' },
          { type: 'toolCall', id: 'b', name: 'wb_draw_text' },
          { type: 'text', text: 'About B.' },
        ],
      },
    });
    const finish = (id: number, call: string, seq: number) =>
      event(id, 'tool_execution_end', {
        pblInputId: 1,
        pblSourceReply: 'turn-1',
        toolCallId: call,
        toolName: 'wb_draw_text',
        result: { details: { committedSeq: seq, lastSeq: 4 } },
      });
    const order = (events: PersistedAgentSessionEvent[], running: boolean) =>
      narrationSteps(projectConversation(events, 'planner', running)[0]).map((step) =>
        step.kind === 'say' ? step.text : [step.id, (step.tool.display as { seq: number }).seq],
      );
    expect(order([message], true)).toEqual([]);
    expect(order([message, finish(2, 'a', 0)], true)).toEqual([['tool-1-a', 0], 'About A.']);
    expect(order([message, finish(2, 'a', 0), finish(3, 'b', 1)], false)).toEqual([
      ['tool-1-a', 0],
      'About A.',
      ['tool-1-b', 1],
      'About B.',
    ]);
    const secondReceiptFirst = [message, finish(2, 'b', 1)];
    expect(order(secondReceiptFirst, true)).toEqual([]);
    const both = [...secondReceiptFirst, finish(3, 'a', 0)];
    const history = projectConversation(both, 'planner', false);
    expect(settledBoardCue(history)).toEqual({ key: history[0].id + '/tool-1-b', show: true });
    expect(order(both, false)).toEqual(
      order([message, finish(2, 'a', 0), finish(3, 'b', 1)], false),
    );
    // The transcript reveals exactly the text reached when the reader presents each draw.
    const atSecondBoard = visibleThroughCursor(history[0], {
      replyId: history[0].id,
      partId: 'tool-1-b',
    });
    expect(atSecondBoard.parts.map((part) => (part.kind === 'text' ? part.text : part.id))).toEqual(
      ['tool-1-a', 'About A.', 'tool-1-b'],
    );
    expect(history[0].parts.map((part) => (part.kind === 'text' ? part.text : part.id))).toEqual([
      'tool-1-a',
      'About A.',
      'tool-1-b',
      'About B.',
    ]);
    const page = (slice: PersistedAgentSessionEvent[]) =>
      projectConversation(slice, 'planner', false, undefined, true);
    const merged = mergeConversationHistory([page([message]), page(both.slice(1))]);
    expect(merged[0].parts.map((part) => part.id)).toEqual(history[0].parts.map((part) => part.id));
    expect(order([message], false)).toEqual(['About A.', 'About B.']);
  });

  it('keeps the board guide in the model result and the saved board data in its tool card', () => {
    const details = { ok: true, lastSeq: 1, elements: [{ id: 'diagram' }] };
    const [reply] = projectConversation(
      [
        event(1, 'tool_execution_end', {
          toolCallId: 'read',
          toolName: 'wb_read',
          result: {
            content: [
              { type: 'text', text: JSON.stringify(details) },
              { type: 'text', text: 'Layout guide' },
            ],
            details,
          },
        }),
      ],
      'planner',
      false,
    );
    expect(reply.parts[0]).toMatchObject({ kind: 'tool', result: details });
    expect(JSON.stringify(reply)).not.toContain('Layout guide');
  });

  it('recognizes a tool-only completion after a learner reply in live and paginated history', () => {
    const events = [
      event(1, 'user_message', { text: 'The label uses the stored value.' }),
      event(2, 'message_end', {
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Check the label.' }],
        },
      }),
      event(3, 'tool_execution_end', {
        toolName: 'complete_stage',
        toolCallId: 'finish',
        pblInputId: 1,
        result: { content: [{ type: 'text', text: '{"readyForStudentConfirmation":true}' }] },
      }),
    ];
    const live = projectConversation(events, 'discussion', false);
    const page = (slice: typeof events) =>
      projectConversation(slice, 'discussion', false, undefined, true);
    const receipt = (entries: LearningConversationEntry[]) =>
      entries.flatMap((entry) => entry.parts).find((part) => part.kind === 'tool');
    expect(receipt(live)).toMatchObject({ acknowledgeResponse: true });
    const recent = page(events.slice(2));
    expect(receipt(mergeConversationHistory([recent]))).not.toHaveProperty('acknowledgeResponse');
    expect(receipt(mergeConversationHistory([page(events.slice(0, 2)), recent]))).toMatchObject({
      acknowledgeResponse: true,
    });
  });

  it('resolves separate active-turn and generic capacity guidance in every locale and fallback', async () => {
    const resources = Object.fromEntries(
      supportedLocales.map(({ code }) => [
        code,
        {
          translation: JSON.parse(readFileSync(`lib/i18n/locales/${code}.json`, 'utf8')),
        },
      ]),
    );
    const i18n = createInstance();
    await i18n.init({ lng: defaultLocale, fallbackLng: defaultLocale, resources });
    for (const { code } of supportedLocales) {
      const active = i18n.getFixedT(code)('pblV3.run.contextTurnCapacity');
      const generic = i18n.getFixedT(code)('pblV3.run.contextCapacity');
      expect(active.trim()).not.toBe('');
      expect(active).not.toBe('pblV3.run.contextTurnCapacity');
      expect(active).not.toBe(generic);
    }
    expect(i18n.getFixedT('unsupported')('pblV3.run.contextTurnCapacity')).toBe(
      resources[defaultLocale].translation.pblV3.run.contextTurnCapacity,
    );
  });
  it.each([false, true])(
    'keeps original reply identity across crash recovery (SDK receipt: %s)',
    (sdk) => {
      const response = 'Use Project files in the IDE.';
      const before = [
        event(1, 'user_message', { text: 'Where are my files?' }),
        event(2, 'message_start', message('')),
        event(3, 'message_end', message(response)),
      ];
      const original = projectConversation(before, 'discussion', false)
        .flatMap((e) => e.parts)
        .find((p) => p.kind === 'text' && p.text === response)!;
      const entries = projectConversation(
        [
          ...before,
          event(4, 'session_resumed', {}, 2),
          event(
            5,
            'pbl_learner_handoff',
            { question: response, kind: 'support', toolCallId: 'recovered' },
            2,
          ),
          ...(sdk
            ? [
                event(
                  6,
                  'tool_execution_end',
                  {
                    toolName: 'respond_to_learner',
                    toolCallId: 'recovered',
                    result: { content: [{ type: 'text', text: JSON.stringify({ response }) }] },
                  },
                  2,
                ),
              ]
            : []),
          event(7, 'session_end', { status: 'succeeded' }, 2),
        ],
        'discussion',
        false,
      );
      const replies = entries
        .flatMap((e) => e.parts)
        .filter((p) => p.kind === 'text' && p.text === response);
      expect(replies).toEqual([original]);
      if (sdk)
        expect(entries.flatMap((e) => e.parts)).toContainEqual(
          expect.objectContaining({
            kind: 'tool',
            name: 'respond_to_learner',
            status: 'succeeded',
          }),
        );
    },
  );

  it('deduplicates recovered handoffs when older history pages arrive without losing a later identical reply', () => {
    const response = 'Use Project files in the IDE.';
    const older = projectConversation(
      [event(2, 'message_end', { ...message(response), pblMessageId: 2, pblInputId: 1 })],
      'discussion',
      false,
      undefined,
      true,
    );
    const newer = projectConversation(
      [
        event(
          5,
          'pbl_learner_handoff',
          { question: response, toolCallId: 'recovered', pblInputId: 1 },
          2,
        ),
        event(6, 'session_end', { status: 'succeeded', pblInputId: 1 }, 2),
        event(7, 'user_message', { text: 'Please remind me.' }),
        event(
          8,
          'pbl_learner_handoff',
          { question: response, toolCallId: 'new-answer', pblInputId: 7 },
          3,
        ),
      ],
      'discussion',
      false,
      undefined,
      true,
    );
    const pages = [older, newer];
    const saved = structuredClone(pages);
    const parts = mergeConversationHistory(pages)
      .flatMap((e) => e.parts)
      .filter((p) => p.kind === 'text' && p.text === response);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.id).toBe(older[0]!.parts[0]!.id);
    expect(pages).toEqual(saved);
  });

  it('deduplicates a multi-block answer across attempts without suppressing independent model replies', () => {
    const content = [
      { type: 'text', text: 'First explanation.' },
      { type: 'text', text: 'Second explanation.' },
    ];
    const entries = projectConversation(
      [
        event(1, 'user_message', { text: 'Help me navigate.' }),
        event(2, 'message_end', { message: { role: 'assistant', content } }),
        event(
          3,
          'pbl_learner_handoff',
          { question: 'First explanation.\nSecond explanation.', toolCallId: 'recovery' },
          2,
        ),
        event(4, 'message_end', message('A genuine later model reply.'), 2),
        event(5, 'message_end', message('A genuine later model reply.'), 2),
      ],
      'discussion',
      false,
    );
    expect(
      entries
        .flatMap((e) => e.parts)
        .filter((p) => p.kind === 'text')
        .map((p) => p.text),
    ).toEqual([
      'Help me navigate.',
      'First explanation.',
      'Second explanation.',
      'A genuine later model reply.',
      'A genuine later model reply.',
    ]);
  });

  it('deduplicates a committed handoff and its SDK receipt by call identity across learner turns', () => {
    const question = 'Which build requirement should we clarify?';
    const receipt = {
      toolName: 'request_learner_help',
      toolCallId: 'help-1',
      isError: false,
      result: { content: [{ type: 'text', text: JSON.stringify({ question }) }] },
    };
    const entries = projectConversation(
      [
        event(1, 'pbl_learner_handoff', { question, toolCallId: 'help-1' }),
        event(2, 'tool_execution_end', receipt),
        event(3, 'user_message', { text: 'Please explain.' }),
        event(4, 'pbl_learner_handoff', { question, toolCallId: 'help-2' }),
        event(5, 'tool_execution_end', { ...receipt, toolCallId: 'help-2' }),
      ],
      'discussion',
      false,
    );
    expect(
      entries
        .flatMap((entry) => entry.parts)
        .filter((part) => part.kind === 'text' && part.text === question),
    ).toHaveLength(2);
  });

  it('keeps the question after model prose even if the transactional event wins the append race', () => {
    const question = 'What should we clarify?';
    const entries = projectConversation(
      [
        event(1, 'pbl_learner_handoff', { question, toolCallId: 'help-1' }),
        event(2, 'message_end', message('Here is the build problem.')),
        event(3, 'tool_execution_end', {
          toolName: 'request_learner_help',
          toolCallId: 'help-1',
          isError: false,
          result: { content: [{ type: 'text', text: JSON.stringify({ question }) }] },
        }),
      ],
      'discussion',
      false,
    );
    expect(
      entries
        .flatMap((entry) => entry.parts)
        .filter((part) => part.kind === 'text')
        .map((part) => part.text),
    ).toEqual(['Here is the build problem.', question]);
  });

  it('keeps the latest large model message whole when a host handoff follows it', () => {
    const text = 'Long teaching explanation. '.repeat(30000);
    const question = 'What should we clarify?';
    const entries = projectConversation(
      [
        event(1, 'message_end', message(text)),
        event(2, 'pbl_learner_handoff', { question, toolCallId: 'help-1' }),
        event(3, 'tool_execution_end', {
          toolName: 'request_learner_help',
          toolCallId: 'help-1',
          isError: false,
          result: { content: [{ type: 'text', text: JSON.stringify({ question }) }] },
        }),
      ],
      'discussion',
      false,
    );
    const parts = entries.flatMap((entry) => entry.parts);
    expect(parts.some((part) => part.kind === 'text' && part.text === text)).toBe(true);
    expect(parts.filter((part) => part.kind === 'text' && part.text === question)).toHaveLength(1);
  });

  it('keeps thinking identity and duration when only the latest snapshot survives compaction', () => {
    const track = createThinkingTimingTracker();
    const frame = (thinking: string, text = '') => ({
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking }, ...(text ? [{ type: 'text', text }] : [])],
      },
    });
    const start = event(2, 'message_start', track('message_start', frame(''), 2));
    const first = event(10, 'message_update', track('message_update', frame('Considering'), 10));
    const original = projectConversation([start, first], 'discussion', true)[0]!.parts[0]!;
    const updated = event(
      20,
      'message_update',
      track('message_update', frame('Considering more'), 20),
    );
    const live = projectConversation([start, updated], 'discussion', true)[0]!.parts[0]!;
    expect(live).toMatchObject({ id: original.id, startedAt: 10, streaming: true });
    track('message_update', frame('Considering more', 'Answer'), 30);
    const end = event(
      50,
      'message_end',
      track('message_end', frame('Considering more', 'Answer'), 50),
    );
    const replay = projectConversation([start, end], 'discussion', false)[0]!.parts[0]!;
    expect(replay).toMatchObject({ id: original.id, startedAt: 10, endedAt: 30, streaming: false });
  });

  it('tracks separate thinking blocks and resets anchors for the next message', () => {
    const track = createThinkingTimingTracker();
    const frame = (...content: unknown[]) => ({ message: { role: 'assistant', content } });
    track('message_start', frame(), 1);
    track('message_update', frame({ type: 'thinking', thinking: 'First' }), 5);
    track(
      'message_update',
      frame({ type: 'thinking', thinking: 'First' }, { type: 'text', text: 'A' }),
      9,
    );
    const second = frame(
      { type: 'thinking', thinking: 'First' },
      { type: 'text', text: 'A' },
      { type: 'thinking', thinking: 'Second' },
    );
    track('message_update', second, 20);
    expect(track('message_end', second, 25)).toMatchObject({
      pblThinkingTimings: { 0: { startedAt: 5, endedAt: 9 }, 2: { startedAt: 20, endedAt: 25 } },
    });
    track('message_start', frame(), 40);
    expect(track('message_end', frame({ type: 'thinking', thinking: 'New' }), 50)).toMatchObject({
      pblThinkingTimings: { 0: { startedAt: 50, endedAt: 50 } },
    });
  });

  it.each([true, false])(
    'shows one question body while retaining the full review card (already spoken: %s)',
    (spoken) => {
      const question = 'What does the caller receive?';
      const result = {
        content: [{ type: 'text', text: JSON.stringify({ question, waitForStudent: true }) }],
      };
      const entries = projectConversation(
        [
          event(1, 'session_start', {}),
          event(
            2,
            'message_end',
            message('The goal is to add a task.' + (spoken ? ` ${question}` : '')),
          ),
          event(3, 'tool_execution_start', {
            toolName: 'request_skill_review',
            toolCallId: 'review',
            args: { question },
          }),
          event(4, 'tool_execution_end', {
            toolName: 'request_skill_review',
            toolCallId: 'review',
            isError: false,
            result,
          }),
        ],
        'discussion',
        false,
      );
      const parts = entries.flatMap((entry) => entry.parts);
      expect(
        parts.filter((part) => part.kind === 'text' && part.text.includes(question)),
      ).toHaveLength(1);
      expect(parts.find((part) => part.kind === 'tool')).toMatchObject({
        args: { question },
        result,
        status: 'succeeded',
      });
    },
  );
  it('keeps the latest reply and thinking complete beyond the history byte budget', () => {
    const text = 'Detailed explanation. '.repeat(60_000);
    const thinking = 'Thinking. '.repeat(60_000);
    const output = projectConversation(
      [
        event(1, 'user_message', { text: 'Please explain' }),
        event(2, 'message_end', {
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking },
              { type: 'text', text },
            ],
          },
        }),
      ],
      'discussion',
      false,
    );
    const parts = output.at(-1)!.parts;
    expect(parts.find((p) => p.kind === 'text')).toMatchObject({ text });
    expect(parts.find((p) => p.kind === 'thinking')).toMatchObject({ text: thinking });
    expect(output.at(-1)!.omitted).not.toBe(true);
  });
  it('bounds aggregate tool payloads in one turn while preserving the latest normal payload whole', () => {
    const events: PersistedAgentSessionEvent[] = [];
    const text = 'tool output '.repeat(4000);
    for (let i = 0; i < 100; i++)
      events.push(
        event(i + 1, 'tool_execution_end', {
          toolName: 'read_file',
          toolCallId: `call-${i}`,
          isError: false,
          result: { content: [{ type: 'text', text }], details: { index: i } },
        }),
      );
    const output = projectConversation(events, 'coder', false);
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(600000);
    expect(output.some((e) => e.omitted)).toBe(true);
    expect(output[0]!.parts.at(-1)).toMatchObject({
      kind: 'tool',
      status: 'succeeded',
      result: { content: [{ type: 'text', text }], details: { index: 99 } },
    });
    expect(events[0].data).toHaveProperty('result.content.0.text', text);
  });
  it('keeps full long, nested payloads, progress and display for every emitted tool', () => {
    const text = 'full-output\n'.repeat(7000);
    const output = projectConversation(
      [
        event(1, 'tool_execution_start', {
          toolName: 'new_course_tool',
          toolCallId: 'x',
          args: { count: 7, options: { enabled: true }, items: [1, 2], text },
        }),
        event(2, 'tool_execution_update', {
          toolName: 'new_course_tool',
          toolCallId: 'x',
          partialResult: { content: [{ type: 'text', text: 'Halfway' }], details: { percent: 50 } },
        }),
        event(3, 'tool_execution_end', {
          toolName: 'new_course_tool',
          toolCallId: 'x',
          isError: true,
          result: { content: [{ type: 'text', text }], details: { display: 'Full display' } },
        }),
        event(4, 'session_end', { status: 'succeeded' }),
      ],
      'coder',
      false,
    );
    const part = output[0]!.parts[0]!;
    expect(part).toMatchObject({
      action: 'tool',
      name: 'new_course_tool',
      status: 'failed',
      args: { count: 7, options: { enabled: true }, items: [1, 2], text },
      progress: { kind: 'custom', data: { details: { percent: 50 } } },
      result: { content: [{ type: 'text', text }] },
      display: { display: 'Full display' },
    });
    expect(
      projectConversation(
        [
          event(1, 'tool_execution_update', {
            toolName: 'run_build',
            toolCallId: 'build',
            progress: { kind: 'compile', text: 'Compiling', percent: 50, data: { files: 3 } },
          }),
        ],
        'coder',
        true,
      )[0]!.parts[0],
    ).toMatchObject({ progress: { text: 'Compiling', percent: 50, data: { files: 3 } } });
  });
  it('distinguishes a turn the learner can simply retry from model or provider failures', () => {
    // Only a turn that showed the learner nothing is reported as having no reply.
    expect(
      learningRunFailure('Teaching turn ended without a reply for the learner. Retry to continue.'),
    ).toBe('incomplete');
    // A reply that reached the learner but could not be recorded is on screen: the turn is
    // unfinished, not empty.
    expect(
      learningRunFailure('Teaching turn ended without recording its progress. Retry to continue.'),
    ).toBe('unavailable');
    expect(learningRunFailure('The provider said: Teaching turn ended without a reply')).toBe(
      'unavailable',
    );
    expect(learningRunFailure('request timed out')).toBe('timeout');
    expect(learningRunFailure('401 unauthorized')).toBe('authentication');
    expect(learningRunFailure('PBL_CONTEXT_CAPACITY: oversized current policy')).toBe(
      'contextCapacity',
    );
    expect(learningRunFailure('Error: PBL_CONTEXT_ACTIVE_TURN_CAPACITY: private tool output')).toBe(
      'contextTurnCapacity',
    );
    expect(learningRunFailure('PBL_CONTEXT_COMPACTION_FAILED: upstream failed')).toBe(
      'contextPreparation',
    );
  });
  it('keeps queued student messages and successful worker replies in one turn across exchanges', () => {
    const history: PersistedAgentSessionEvent[] = [];
    for (let round = 0; round < 3; round++) {
      const id = round * 4 + 1;
      history.push(event(id, 'user_message', { text: `Question ${round}`, delivery: 'queued' }));
      const waiting = projectConversation(history, 'discussion', true, 'queued');
      expect(waiting.at(-1)).toMatchObject({ id: `turn-${id}`, status: 'running', parts: [] });
      history.push(event(id + 1, round ? 'session_resumed' : 'session_start', {}));
      const started = projectConversation(history, 'discussion', true, 'running');
      expect(started).toEqual(waiting);
      history.push(
        event(id + 2, 'message_end', message(`Answer ${round}`)),
        event(id + 3, 'session_end', { status: 'succeeded' }),
      );
      const replay = projectConversation(history, 'discussion', false, 'succeeded');
      expect(replay).toHaveLength((round + 1) * 2);
      expect(
        replay.filter((entry) => entry.speaker === 'discussion').map((entry) => entry.status),
      ).toEqual(Array(round + 1).fill('succeeded'));
      expect(replay.at(-1)).toMatchObject({
        id: `turn-${id}`,
        parts: [{ text: `Answer ${round}` }],
      });
    }
  });
  it('does not interpret control-event generations as interrupted worker attempts', () => {
    const history = [
      event(1, 'user_message', { text: 'Start', pblOpening: true }, 3),
      event(2, 'session_resumed', {}, 4),
      event(3, 'message_start', message('Answer'), 4),
      event(4, 'material_extraction', { status: 'succeeded' }, 0),
      event(5, 'message_end', message('Answer complete'), 4),
      event(6, 'session_end', { status: 'succeeded' }, 4),
    ];
    const output = projectConversation(history, 'discussion', false);
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({ status: 'succeeded', parts: [{ text: 'Answer complete' }] });
  });
  it('preserves a real interrupted attempt and starts the next student reply without a phantom failure', () => {
    const history = [
      event(1, 'user_message', { text: 'Help' }),
      event(2, 'session_start', {}),
      event(3, 'message_update', message('Partial')),
      event(4, 'session_resumed', {}, 2),
      event(5, 'message_end', message('Recovered'), 2),
      event(6, 'session_end', { status: 'succeeded' }, 2),
      event(7, 'user_message', { text: 'Continue' }),
      event(8, 'session_resumed', {}),
      event(9, 'session_end', { status: 'failed' }),
    ];
    const output = projectConversation(history, 'discussion', false, 'failed');
    expect(output.map((entry) => entry.status)).toEqual([
      undefined,
      'interrupted',
      'succeeded',
      undefined,
    ]);
    expect(output[1]?.parts[0]).toMatchObject({ text: 'Partial', streaming: false });
  });
  it('does not fabricate an empty failed reply and still shows a queued retry waiting', () => {
    const history = [
      event(1, 'pbl_stage_entered', { milestoneId: 'one' }),
      event(2, 'user_message', { text: 'System opening', pblOpening: true }),
      event(3, 'session_end', { status: 'failed', error: 'Provider unavailable' }),
    ];
    const failed = projectConversation(history, 'discussion', false, 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].boundary).toBeDefined();
    const retrying = projectConversation(history, 'discussion', true, 'queued');
    expect(retrying.at(-1)).toMatchObject({ status: 'running', parts: [] });
  });
  it('keeps the continuation boundary valid after truncation and scopes a retry to its input', () => {
    const before = [
      event(1, 'user_message', { text: 'Explain this file.' }),
      event(2, 'message_end', message('First part.')),
      event(3, 'session_end', { status: 'failed' }),
    ];
    const retry = {
      pblContinueInputId: 1,
      pblContinueReplyId: 'turn-1',
      pblRetryCommandId: 'resume',
      previousStatus: 'failed',
    };
    const after = [
      event(5, 'pbl_turn_retried', retry, 0),
      event(6, 'message_end', message('Next part.')),
    ];
    const continued = projectConversation([...before, ...after], 'planner', false).at(-1)!;
    expect(continued).toMatchObject({ id: 'turn-1', continuationStart: 1 });
    boundConversation([continued], 0);
    expect(continued.continuationStart).toBe(0);
    expect(continued.parts).toMatchObject([{ text: 'Next part.' }]);

    const newInput = event(4, 'user_message', { text: 'Another question.' });
    const unrelated = projectConversation([...before, newInput, ...after], 'planner', false).at(
      -1,
    )!;
    expect(unrelated.inputId).toBe(4);
    expect(unrelated.continuationStart).toBeUndefined();
  });

  it('requires the learner stop to match both the input and retry token', () => {
    const rows = [
      event(1, 'user_message', { pblOpening: true }),
      event(2, 'pbl_turn_retried', { pblRetryCommandId: 'fresh' }),
      event(3, 'session_start', {}),
      event(4, 'message_end', message('A partial reply')),
    ];
    for (const marker of [
      [],
      [event(5, 'pbl_turn_paused', { inputSeq: 1, turnSeq: 1 })],
      [event(5, 'pbl_turn_paused', { inputSeq: 2, turnSeq: 2 })],
    ]) {
      const reply = projectConversation(
        [...rows, ...marker, event(6, 'session_end', { status: 'cancelled' })],
        'planner',
        false,
      ).at(-1);
      expect(reply?.pausedByLearner).toBeUndefined();
    }
  });

  it('binds each explicit retry to its own reply even when successive workers reuse an attempt number', () => {
    const events = [
      event(1, 'user_message', { text: 'Start', pblOpening: true }),
      event(2, 'session_start', {}),
      // The first worker failed before emitting a terminal frame or learner-visible text.
      event(3, 'pbl_turn_retried', { pblRetryCommandId: 'first', previousStatus: 'failed' }, 0),
      event(4, 'session_start', {}),
      event(5, 'message_end', message('Partial reply.')),
      event(6, 'pbl_turn_retried', { pblRetryCommandId: 'second', previousStatus: 'cancelled' }, 0),
      event(7, 'session_resumed', {}),
      event(8, 'message_end', message('Finished reply.')),
      event(9, 'session_end', { status: 'succeeded' }),
      event(10, 'user_message', { text: 'Another question', pblCommandId: 'send' }),
      event(11, 'message_end', message('New answer.')),
    ];
    const replies = projectConversation(events, 'discussion', false);
    expect(replies.map((entry) => [entry.id, entry.inputId, entry.retryCommandId])).toEqual([
      ['turn-4', 1, 'first'],
      ['turn-7', 1, 'second'],
      ['user-10', 10, undefined],
      ['turn-10', 10, undefined],
    ]);
    expect(replies[0]).toMatchObject({ status: 'cancelled', parts: [{ text: 'Partial reply.' }] });
    expect(replies[1]).toMatchObject({ status: 'succeeded', parts: [{ text: 'Finished reply.' }] });
  });
  it('preserves the real worker reply across a bounded retry window and clean handoffs', () => {
    const input = event(1, 'user_message', { pblOpening: true });
    const retry = event(
      3,
      'pbl_turn_retried',
      { pblRetryCommandId: 'resume', previousStatus: 'cancelled' },
      0,
    );
    const priorStart = event(4, 'session_start', {});
    const priorMessage = event(5, 'message_end', message('Before interruption.'));
    const interrupted = event(6, 'session_interrupted', { reason: 'runner shutdown' });
    const start = event(7, 'session_resumed', { reason: 'crash' });
    const text = event(8, 'message_end', message('Continue the explanation.'));
    const end = event(11, 'session_end', { status: 'succeeded' });
    // A worker which releases its lease during shutdown can resume at the same attempt number.
    const full = projectConversation(
      [
        input,
        retry,
        priorStart,
        priorMessage,
        interrupted,
        start,
        text,
        event(9, 'session_interrupted', { reason: 'clean handoff' }),
        event(10, 'session_resumed', { reason: 'clean_handoff' }),
        end,
      ],
      'planner',
      false,
    );
    const limited = projectConversation(
      [input, retry, interrupted, start, text, end],
      'planner',
      false,
    );
    expect(full.at(-1)).toMatchObject({ id: 'turn-7', retryCommandId: 'resume' });
    expect(limited.at(-1)).toEqual(full.at(-1));
    expect(full.find((entry) => entry.id === 'turn-4')).toMatchObject({ status: 'interrupted' });
  });

  it('attaches a byte-omitted worker start only after selecting its attempt', () => {
    const rows = [
      event(1, 'user_message', { pblOpening: true }),
      event(2, 'pbl_turn_retried', { pblRetryCommandId: 'retry', previousStatus: 'failed' }, 0),
      event(3, 'session_start', {}),
      event(4, 'session_end', { status: 'failed' }),
      event(5, 'session_resumed', { pblContentOmitted: true }, 2),
      event(6, 'message_end', message('Recovered.'), 2),
    ];
    const output = projectConversation(rows, 'planner', false);
    expect(output.filter((entry) => entry.id === 'turn-5')).toHaveLength(1);
    expect(output.at(-1)).toMatchObject({
      id: 'turn-5',
      omitted: true,
      parts: [{ text: 'Recovered.' }],
    });
  });
  it('exposes the next-action receipt only after a successful completion call', () => {
    const result = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ readyForStudentConfirmation: true, projectCompleted: false }),
        },
      ],
    };
    const [turn] = projectConversation(
      [
        event(1, 'session_start', {}),
        event(2, 'tool_execution_end', {
          toolName: 'complete_stage',
          toolCallId: 'failed',
          result,
          isError: true,
        }),
        event(3, 'tool_execution_end', {
          toolName: 'complete_stage',
          toolCallId: 'committed',
          result,
        }),
      ],
      'planner',
      false,
    );
    expect(turn.parts[0]).not.toHaveProperty('readyForStudentConfirmation');
    expect(turn.parts[1]).toMatchObject({ readyForStudentConfirmation: true });
  });
  it('distinguishes a recovered tool gate from a stalled model turn without leaking diagnostics', () => {
    const recovered = projectConversation(
      [
        event(1, 'session_start', {}),
        event(2, 'tool_execution_end', {
          toolName: 'complete_stage',
          toolCallId: 'gate',
          isError: true,
        }),
        event(3, 'message_end', message('We still need to review the plan.')),
        event(4, 'session_end', { status: 'succeeded' }),
      ],
      'planner',
      false,
    );
    expect(recovered[0]).toMatchObject({
      status: 'succeeded',
      parts: [{ status: 'failed' }, { text: 'We still need to review the plan.' }],
    });
    expect(recovered[0].failure).toBeUndefined();
    const failed = projectConversation(
      [
        event(1, 'session_start', {}),
        event(2, 'message_end', message('Partial reply')),
        event(3, 'session_end', {
          status: 'failed',
          error:
            'Teaching turn timed out after 120 seconds without progress (model). private-provider-diagnostic',
        }),
      ],
      'planner',
      false,
      'failed',
    );
    expect(failed[0]).toMatchObject({
      status: 'failed',
      failure: 'timeout',
      parts: [{ text: 'Partial reply', streaming: false }],
    });
    expect(JSON.stringify(failed)).not.toContain('private-provider');
  });
  it('replays durable stage dividers and hides system opening requests', () => {
    const boundary = {
      milestoneId: 'one',
      milestoneTitle: 'First outcome',
      milestoneIndex: 0,
      stageIndex: 0,
      step: 'teaching',
      total: 7,
    };
    const output = projectConversation(
      [
        event(1, 'pbl_stage_entered', boundary),
        event(2, 'user_message', { text: 'System stage entry', pblOpening: true }),
        event(3, 'message_end', message('Welcome to your project')),
        event(4, 'user_message', { text: 'My first answer' }),
      ],
      'discussion',
      false,
    );
    expect(output).toHaveLength(3);
    expect(output[0]?.boundary).toEqual(boundary);
    expect(output[1]?.speaker).toBe('discussion');
    expect(output[2]?.speaker).toBe('user');
    expect(JSON.stringify(output)).not.toContain('System stage entry');
  });
  it('updates a single text block and preserves full tool output in order', () => {
    const history = [
      event(1, 'user_message', { text: 'Please explain' }),
      event(2, 'message_start', message('')),
      event(3, 'message_update', message('Hel')),
      event(4, 'message_update', message('Hello')),
      event(5, 'message_end', message('Hello')),
      event(6, 'tool_execution_start', {
        toolName: 'write_file',
        toolCallId: 'w',
        args: { text: 'print(1)' },
      }),
      event(7, 'tool_execution_end', {
        toolName: 'write_file',
        toolCallId: 'w',
        result: { content: [{ type: 'text', text: 'PRIVATE OUTPUT' }] },
      }),
      event(8, 'tool_execution_start', { toolName: 'read_next_skill', toolCallId: 's' }),
      event(9, 'tool_execution_end', {
        toolName: 'read_next_skill',
        toolCallId: 's',
        result: { content: [{ type: 'text', text: 'SECRET PROTOCOL' }] },
      }),
      event(10, 'message_start', message('Done')),
      event(11, 'message_update', message('Done, now review')),
    ];
    const output = projectConversation(history, 'coder', true);
    expect(output).toHaveLength(2);
    expect(output[1]!.parts.map((p) => p.kind)).toEqual(['text', 'tool', 'tool', 'text']);
    expect(output[1]!.parts[0]).toMatchObject({ text: 'Hello', streaming: false });
    expect(output[1]!.parts[3]).toMatchObject({ text: 'Done, now review', streaming: true });
    expect(JSON.stringify(output)).toContain('PRIVATE OUTPUT');
    expect(JSON.stringify(output)).toContain('SECRET PROTOCOL');
  });
  it('preserves full thinking snapshots and duration in live and replay output', () => {
    const frame = (thinking: string, text = '') => ({
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking }, ...(text ? [{ type: 'text', text }] : [])],
      },
    });
    const history = [
      event(1, 'session_start', {}),
      event(2, 'message_start', frame('')),
      event(3, 'message_update', frame('Consider the input.')),
    ];
    const first = projectConversation(history, 'discussion', true);
    expect(first[0]?.parts).toEqual([
      {
        kind: 'thinking',
        id: 'thinking-2-0',
        messageId: 2,
        text: 'Consider the input.',
        startedAt: 3,
        streaming: true,
      },
    ]);
    history.push(event(7, 'message_update', frame('Consider the input and output.', 'Explain')));
    history.push(event(8, 'thinking_end', {}));
    history.push(event(9, 'message_end', frame('Consider the input and output.', 'Explanation')));
    history.push(event(10, 'session_end', { status: 'succeeded' }));
    const replay = projectConversation(history, 'discussion', false);
    expect(replay[0]?.status).toBe('succeeded');
    expect(replay[0]?.parts.map((p) => p.kind)).toEqual(['thinking', 'text']);
    expect(replay[0]?.parts[0]).toMatchObject({ endedAt: 7, streaming: false });
    expect(replay[0]?.parts[1]).toMatchObject({ text: 'Explanation', streaming: false });
    expect(projectConversation(history, 'discussion', true)).toEqual(replay);
    expect(replay[0]?.parts[0]).toMatchObject({ text: 'Consider the input and output.' });
    expect(JSON.stringify(first)).toContain('Consider the input.');
  });
  it('shows one pre-content wait and separates cancellation/retry without animating history', () => {
    const history = [event(1, 'user_message', { text: 'Explain' }), event(2, 'session_start', {})];
    expect(projectConversation(history, 'mentor', true)[1]).toMatchObject({
      status: 'running',
      parts: [],
    });
    history.push(event(3, 'session_end', { status: 'cancelled', error: 'SECRET' }));
    const queued = projectConversation(history, 'mentor', true, 'queued');
    expect(queued.map((p) => p.status)).toEqual([undefined, 'cancelled', 'running']);
    history.push(
      event(4, 'session_start', {}, 2),
      event(5, 'message_end', message('Retry reply'), 2),
      event(6, 'session_end', { status: 'succeeded' }, 2),
    );
    const replay = projectConversation(history, 'mentor', false);
    expect(replay.map((p) => p.status)).toEqual([undefined, 'cancelled', 'succeeded']);
    expect(JSON.stringify(replay)).not.toContain('SECRET');
  });
  it('preserves full structured tool inputs, outputs and skill content', () => {
    const result = (value: unknown) => ({
      content: [{ type: 'text', text: JSON.stringify(value) }],
    });
    const output = projectConversation(
      [
        event(1, 'tool_execution_start', {
          toolName: 'read_file',
          toolCallId: 'r',
          args: { path: 'src/main.py', token: 'SECRET' },
        }),
        event(2, 'tool_execution_end', {
          toolName: 'read_file',
          toolCallId: 'r',
          result: result({ text: 'print(1)', hash: 'SECRET' }),
        }),
        event(3, 'tool_execution_start', {
          toolName: 'read_next_skill',
          toolCallId: 's',
          args: { studentFeedback: 'INTERNAL' },
        }),
        event(4, 'tool_execution_end', {
          toolName: 'read_next_skill',
          toolCallId: 's',
          result: result({ section: 'A-teach.md', content: 'PROTOCOL' }),
        }),
        event(5, 'session_end', { status: 'succeeded' }),
      ],
      'coder',
      false,
    );
    expect(output[0]?.parts[0]).toMatchObject({
      name: 'read_file',
      args: { path: 'src/main.py', token: 'SECRET' },
      result: result({ text: 'print(1)', hash: 'SECRET' }),
      startedAt: 1,
      endedAt: 2,
    });
    expect(output[0]?.parts[1]).toMatchObject({ name: 'read_next_skill', status: 'succeeded' });
    expect(JSON.stringify(output)).toContain('SECRET');
    expect(JSON.stringify(output)).toContain('INTERNAL');
    expect(JSON.stringify(output)).toContain('PROTOCOL');
  });
  it('marks only later-recovered teaching tools while retaining original errors and file failures', () => {
    const result = { content: [{ type: 'text', text: 'Protocol guard rejected the call' }] };
    const entries = projectConversation(
      [
        event(1, 'user_message', { text: 'I understand, finish the recap.' }),
        event(2, 'tool_execution_end', {
          toolName: 'complete_stage',
          toolCallId: 'failed',
          isError: true,
          result,
        }),
        event(3, 'tool_execution_end', {
          toolName: 'read_file',
          toolCallId: 'file-failed',
          isError: true,
          result,
        }),
        event(4, 'tool_execution_end', {
          toolName: 'complete_stage',
          toolCallId: 'success',
          result: { content: [] },
        }),
        event(5, 'tool_execution_end', {
          toolName: 'request_skill_review',
          toolCallId: 'unresolved',
          isError: true,
          result,
        }),
        event(6, 'session_end', { status: 'succeeded' }),
      ],
      'mentor',
      false,
    );
    const tools = entries.flatMap((entry) => entry.parts).filter((part) => part.kind === 'tool');
    expect(tools[0]).toMatchObject({ status: 'failed', recovered: true, result });
    expect(tools[1]).toMatchObject({ status: 'failed', recovered: false });
    expect(tools[2]).toMatchObject({ status: 'succeeded', recovered: false });
    expect(tools[3]).toMatchObject({ status: 'failed', recovered: false });
  });

  it('recomputes recovery across history pages without crossing learner inputs or role sessions', () => {
    const failure: LearningConversationEntry = {
      id: 'pbl-role-first:turn-1',
      inputId: 5,
      speaker: 'mentor',
      parts: [
        {
          id: 'failed',
          kind: 'tool',
          action: 'skill',
          name: 'read_next_skill',
          args: { studentFeedback: 'The learner has answered the current question.' },
          status: 'failed',
        },
      ],
    };
    const success: LearningConversationEntry = {
      ...failure,
      id: 'pbl-role-first:turn-2',
      parts: [
        { ...failure.parts[0], id: 'success', kind: 'tool', action: 'skill', status: 'succeeded' },
      ],
    };
    const before = structuredClone(failure);
    for (const changed of [
      { ...success, inputId: 6 },
      { ...success, id: 'pbl-role-second:turn-2' },
      { ...success, inputId: undefined },
      { ...success, parts: [{ ...success.parts[0], args: undefined }] },
      { ...success, parts: [{ ...success.parts[0], args: {} }] },
    ])
      expect(markRecoveredTeachingTools([failure, changed])[0].parts[0]).toMatchObject({
        recovered: false,
      });
    expect(markRecoveredTeachingTools([success, failure])[1].parts[0]).toMatchObject({
      recovered: false,
    });
    const merged = mergeConversationHistory([[failure], [success]]);
    expect(merged[0].parts[0]).toMatchObject({ recovered: true });
    expect(failure).toEqual(before);
  });

  it('keeps a failed skill advancement visible after a successful reread in live and paginated history', () => {
    const events = [
      event(1, 'user_message', { text: 'I understand, continue.' }),
      event(2, 'tool_execution_end', {
        toolName: 'read_next_skill',
        toolCallId: 'advance-failed',
        args: { studentFeedback: 'The learner understood the current goal.' },
        isError: true,
        result: { error: 'File access is temporarily unavailable.' },
      }),
      event(3, 'tool_execution_end', {
        toolName: 'read_next_skill',
        toolCallId: 'reread',
        args: {},
        result: { content: [] },
      }),
    ];
    const live = projectConversation(events, 'mentor', false);
    const tools = live.flatMap((entry) => entry.parts).filter((part) => part.kind === 'tool');
    expect(tools[0]).toMatchObject({ status: 'failed', recovered: false });
    const pages = [
      live.map((entry) => ({ ...entry, parts: entry.parts.slice(0, 1) })),
      live.map((entry) => ({ ...entry, parts: entry.parts.slice(1) })),
    ];
    expect(mergeConversationHistory(pages).flatMap((entry) => entry.parts)[1]).toMatchObject({
      status: 'failed',
      recovered: false,
    });
    const recovered = projectConversation(
      [
        ...events,
        event(4, 'tool_execution_end', {
          toolName: 'read_next_skill',
          toolCallId: 'advance-succeeded',
          args: { studentFeedback: 'The learner understood the current goal.' },
          result: { content: [] },
        }),
      ],
      'mentor',
      false,
    );
    expect(
      recovered.flatMap((entry) => entry.parts).find((part) => part.id === tools[0].id),
    ).toMatchObject({ status: 'failed', recovered: true });
  });

  it.each([null, false, 0, true, 1, [], {}].map((studentFeedback) => ({ studentFeedback })))(
    'does not infer skill recovery from non-string feedback $studentFeedback',
    ({ studentFeedback }) => {
      for (const laterArgs of [{}, { studentFeedback: 'The learner understood.' }]) {
        const events = [
          event(1, 'user_message', { text: 'Continue.' }),
          event(2, 'tool_execution_end', {
            toolName: 'read_next_skill',
            toolCallId: 'failed',
            args: { studentFeedback },
            isError: true,
          }),
          event(3, 'tool_execution_end', {
            toolName: 'read_next_skill',
            toolCallId: 'later-success',
            args: laterArgs,
          }),
        ];
        const live = projectConversation(events, 'mentor', false);
        const failure = live
          .flatMap((entry) => entry.parts)
          .find((part) => part.kind === 'tool' && part.status === 'failed');
        expect(failure).toMatchObject({ status: 'failed', recovered: false });
        const pages = [
          live.map((entry) => ({ ...entry, parts: entry.parts.slice(0, 1) })),
          live.map((entry) => ({ ...entry, parts: entry.parts.slice(1) })),
        ];
        expect(
          mergeConversationHistory(pages)
            .flatMap((entry) => entry.parts)
            .find((part) => part.kind === 'tool' && part.status === 'failed'),
        ).toMatchObject({ status: 'failed', recovered: false });
      }
    },
  );

  it('settles partial thinking and tool activity when the worker is interrupted', () => {
    const output = projectConversation(
      [
        event(1, 'message_update', {
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Working' }] },
        }),
        event(2, 'tool_execution_start', { toolName: 'run_build', toolCallId: 'build' }),
        event(3, 'session_interrupted', { reason: 'SECRET INFRASTRUCTURE' }),
      ],
      'coder',
      false,
    );
    expect(output[0]?.status).toBe('interrupted');
    expect(output[0]?.parts[0]).toMatchObject({ streaming: false, endedAt: 2 });
    expect(output[0]?.parts[1]).toMatchObject({ status: 'interrupted', endedAt: 3 });
    expect(JSON.stringify(output)).not.toContain('SECRET');
  });
  it('settles interrupted tools and retains saved review questions on a failed turn', () => {
    const history = [
      event(1, 'tool_execution_start', { toolName: 'run_build', toolCallId: 'b' }),
      event(2, 'tool_execution_end', {
        toolName: 'request_skill_review',
        toolCallId: 'q',
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ question: 'Why this choice?', waitForStudent: true }),
            },
          ],
        },
      }),
    ];
    const output = projectConversation(history, 'planner', false);
    expect(output[0]!.parts[0]).toMatchObject({ status: 'interrupted' });
    expect(output[0]!.parts.at(-1)).toMatchObject({ text: 'Why this choice?' });
  });
  it('does not conflate retry attempts and preserves the failed tool result', () => {
    const output = projectConversation(
      [
        event(1, 'tool_execution_start', { toolName: 'read_file', toolCallId: 'x' }),
        event(
          2,
          'tool_execution_end',
          {
            toolName: 'read_file',
            toolCallId: 'x',
            isError: true,
            result: { error: 'secret provider URL' },
          },
          2,
        ),
      ],
      'coder',
      false,
    );
    expect(output).toHaveLength(2);
    expect(output[0]!.parts[0]).toMatchObject({ status: 'interrupted' });
    expect(output[1]!.parts[0]).toMatchObject({ status: 'failed' });
    expect(output[1]!.parts[0]).toMatchObject({ result: { error: 'secret provider URL' } });
  });
});
describe('general teaching protocols', () => {
  const definition = installedProject({ id: 'greeting-python-lab', version: '1.1.0' }).definition;
  const REMOVED_TOOLS =
    /read_next_skill|request_skill_review|complete_stage|request_learner_help|respond_to_learner/;
  function prompt(milestoneIndex: number, stageIndex: number) {
    const milestone = definition.milestones[milestoneIndex]!;
    const stage = milestone.stages[stageIndex]!;
    return renderTeachingPrompt({
      definition,
      milestone,
      stage,
      role: 'agent' in stage ? stage.agent : 'discussion',
      stageKey: `${milestone.id}:${stageIndex}`,
      skill: { ...stageSkill(stage), documents: [] },
      collected: startOrchestration(definition).state.collected[milestone.id]!,
    }).systemPrompt;
  }
  // Built-in guidance is chosen by the kind of step alone; the rest of a stage is not read.
  const guidance = (stage: object) => stageSkill(stage as StageDefinition);
  const sections = (stage: object) => guidance(stage).sections.map((section) => section.name);
  it('gives decision discussion neutral options and keeps a decision-free milestone immediately continuable', () => {
    const noDecisions = structuredClone(definition);
    noDecisions.milestones[0]!.decisions = [];
    const { state } = startOrchestration(noDecisions);
    state.position.stageIndex = 1;
    expect(allowedStudentActions(noDecisions, state)).toContain('next');
    const discussion = prompt(0, 1);
    expect(discussion).toContain(
      'discuss offered decisions neutrally; only learner control submissions record choices',
    );
    expect(discussion).not.toMatch(/rubricPreferences|answerKeys|correctOption/);
  });
  it('aligns the final recap with the project boundary its exit uses', () => {
    const lastIndex = definition.milestones.length - 1;
    expect(
      isFinalProjectRecap(
        definition,
        { milestoneIndex: 0, stageIndex: 6 },
        definition.milestones[0]!.stages[6]!,
      ),
    ).toBe(false);
    expect(prompt(0, 6)).toContain(
      '"learningRoadmap":{"currentStep":"recap","nextStep":"next_milestone"}',
    );
    expect(
      isFinalProjectRecap(
        definition,
        { milestoneIndex: lastIndex, stageIndex: 6 },
        definition.milestones[lastIndex]!.stages[6]!,
      ),
    ).toBe(true);
    expect(prompt(lastIndex, 6)).toContain(
      '"learningRoadmap":{"currentStep":"recap","nextStep":"project_complete"}',
    );
    // Neither recap is told to end anything through a tool: the learner's button does that.
    for (const recap of [prompt(0, 6), prompt(lastIndex, 6)])
      expect(recap).not.toMatch(REMOVED_TOOLS);
  });
  it('does not mistake a named pre-decision skill for mentor reflection', () => {
    const teaching = { kind: 'mentor_say', agent: 'discussion', skill: 'discussion-pre-decision' };
    expect(sections(teaching)).toEqual(['A-teach.md', 'B-dialogue.md']);
    expect(JSON.stringify(guidance(teaching))).not.toMatch(/Future Self|Spring Boot|Java|M[0-9]/);
    const recap = { kind: 'mentor_say', agent: 'mentor', skill: 'recap' };
    expect(sections(recap)).toEqual(['A-evidence.md', 'B-reflect.md']);
  });
  it('gives each built-in step its guidance in order, with no step of its own to register', () => {
    const steps = [
      { kind: 'mentor_say', agent: 'discussion' },
      { kind: 'dialogue', agent: 'discussion' },
      { kind: 'produce', writes: 'plan' },
      { kind: 'produce', writes: 'code' },
      { kind: 'mentor_say', agent: 'mentor', skill: 'recap' },
    ];
    expect(steps.map(sections)).toEqual([
      ['A-teach.md', 'B-dialogue.md'],
      ['A-decide.md'],
      ['A-generate.md', 'B-review.md'],
      ['A-implement.md', 'B-review.md'],
      ['A-evidence.md', 'B-reflect.md'],
    ]);
    // Tests and the quiz are covered by the platform Skill for a check alone.
    for (const checker of ['tests', 'quiz'])
      expect(guidance({ kind: 'check', checker })).toEqual({ root: '', sections: [] });
    for (const step of steps) {
      const skill = guidance(step);
      // Built-in samples have no shared course Skill; every section says something.
      expect(skill.root).toBe('');
      for (const section of skill.sections) expect(section.text.trim()).not.toBe('');
      // Guidance is what to teach. Nothing in it reports progress or ends the step.
      expect(JSON.stringify(skill)).not.toMatch(REMOVED_TOOLS);
    }
  });
});

it('protects the current reply independently of a later pending question fallback', () => {
  const text = 'Large current reply. '.repeat(120_000);
  const entries = projectConversation([event(1, 'message_end', message(text))], 'coder', false);
  const currentId = entries[0]!.id;
  entries.push({
    id: 'pending-question',
    speaker: 'coder',
    parts: [{ kind: 'text', id: 'q', text: 'Can you explain this?' }],
  });
  boundConversation(entries, 1024, new Set([`${currentId}:${entries[0]!.parts[0]!.id}`]));
  expect(entries[0]!.parts).toMatchObject([{ text }]);
});

it('counts recovered bubble text against the same newest-first history budget as tool cards', () => {
  const entries: LearningConversationEntry[] = ['Older prompt.', 'Latest prompt.'].map(
    (restingHandoff, index) => ({
      id: String(index),
      speaker: 'planner',
      status: 'succeeded',
      parts: [],
      restingHandoff,
    }),
  );
  boundConversation(entries, Buffer.byteLength(JSON.stringify(entries[1].restingHandoff)));
  expect(recoveredReviewSpeech(entries[1])?.text).toBe('Latest prompt.');
  expect(recoveredReviewSpeech(entries[0])).toBeUndefined();
  expect(entries[0].omitted).toBe(true);
});

it('bounds earlier model messages in a single long Agent turn without limiting the latest message', () => {
  const events = [event(1, 'user_message', { text: 'Please implement this.' })];
  const old = 'Older explanation. '.repeat(40_000);
  const current = 'Current reasoning and text. '.repeat(50_000);
  for (let n = 0; n < 12; n++) {
    events.push(event(2 + n * 3, 'message_start', message('')));
    events.push(event(3 + n * 3, 'message_end', message(old + n)));
  }
  events.push(event(100, 'message_start', message('')));
  events.push(event(101, 'message_update', message(current)));
  const entries = projectConversation(events, 'coder', true);
  expect(JSON.stringify(entries)).toContain(current);
  expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThan(
    Buffer.byteLength(current) + 550_000,
  );
  expect(entries.some((entry) => entry.omitted)).toBe(true);
});

it.each([false, true])(
  'presents one canonical full review across ordinary paraphrases and crash recovery (SDK receipt: %s)',
  (sdk) => {
    const response = 'The plan follows your saved choice.\n\nAny changes to this version?';
    const call = {
      type: 'toolCall',
      id: 'one',
      name: 'request_skill_review',
      arguments: { response },
    };
    const events = [
      event(1, 'user_message', { text: 'Review my plan.' }),
      event(2, 'message_end', {
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Private reasoning remains expandable.' },
            { type: 'text', text: 'The plan is ready. Do you want to change anything?' },
            call,
          ],
        },
      }),
      event(3, 'pbl_learner_handoff', {
        canonical: true,
        question: response,
        toolCallId: 'one',
        pblInputId: 1,
      }),
      ...(sdk
        ? [
            event(4, 'tool_execution_end', {
              toolName: 'request_skill_review',
              toolCallId: 'one',
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      canonical: true,
                      response,
                      question: 'Any changes to this version?',
                    }),
                  },
                ],
              },
            }),
          ]
        : []),
      event(5, 'session_end', { status: 'succeeded' }),
    ];
    // A classic review can speak a draft and submit the formal response in the same frame.
    const pages = [events.slice(0, 2), events.slice(2)].map((page) =>
      projectConversation(page, 'planner', false, undefined, true),
    );
    expect(
      mergeConversationHistory(pages).flatMap((entry) =>
        entry.speaker === 'user'
          ? []
          : entry.parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
      ),
    ).toEqual([response]);
    const before = structuredClone(events);
    const parts = projectConversation(events, 'planner', false)
      .filter((entry) => entry.speaker !== 'user')
      .flatMap((entry) => entry.parts);
    expect(parts.filter((part) => part.kind === 'text').map((part) => part.text)).toEqual([
      response,
    ]);
    expect(parts.some((part) => part.kind === 'thinking')).toBe(true);
    if (sdk)
      expect(
        parts.some((part) => part.kind === 'tool' && part.name === 'request_skill_review'),
      ).toBe(true);
    expect(events).toEqual(before);
  },
);

it('reconciles canonical delivery across pages without hiding another role session or a later learner turn', () => {
  const raw = projectConversation(
    [
      event(2, 'message_end', {
        ...message('Earlier prose with a paraphrased question.'),
        pblInputId: 1,
        pblMessageId: 2,
      }),
    ],
    'discussion',
    false,
    undefined,
    true,
  ).map((entry) => ({ ...entry, id: 'pbl-role-first:' + entry.id }));
  const receipt = projectConversation(
    [
      event(4, 'pbl_learner_handoff', {
        pblInputId: 1,
        question: 'Full explanation and one question.',
        canonical: true,
        toolCallId: 'canonical',
      }),
    ],
    'discussion',
    false,
    undefined,
    true,
  ).map((entry) => ({ ...entry, id: 'pbl-role-first:' + entry.id }));
  const another = raw.map((entry) => ({
    ...entry,
    id: entry.id.replace('pbl-role-first', 'pbl-role-other'),
  }));
  const merged = mergeConversationHistory([raw, another, receipt]);
  const texts = merged
    .flatMap((entry) => entry.parts)
    .filter((part) => part.kind === 'text')
    .map((part) => part.text);
  expect(texts).toEqual([
    'Earlier prose with a paraphrased question.',
    'Full explanation and one question.',
  ]);
  const failed = projectConversation(
    [
      event(1, 'user_message', { text: 'Explain.' }),
      event(2, 'message_end', message('Still visible until a handoff commits.')),
      event(3, 'tool_execution_end', {
        toolName: 'request_skill_review',
        toolCallId: 'failed',
        isError: true,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ canonical: true, response: 'Uncommitted.' }) },
          ],
        },
      }),
    ],
    'discussion',
    false,
  );
  expect(
    failed
      .filter((entry) => entry.speaker !== 'user')
      .flatMap((entry) => entry.parts)
      .filter((part) => part.kind === 'text')
      .map((part) => part.text),
  ).toEqual(['Still visible until a handoff commits.']);
});

it.each([
  ['wb_open', '**浏览器**发送问题。', '浏览器发送问题。', true],
  ['wb_open', 'Read [the file](#pbl-file=a.py).', 'Read [the file](#pbl-file=b.py).', false],
  ['cue_user', 'Run `test_a`.', 'Run `testa`.', false],
])('only folds matching legacy instructions after %s: %s', (toolName, original, receipt, same) => {
  const events = [
    event(1, 'user_message', { pblOpening: true }),
    event(2, 'tool_execution_end', { toolCallId: 'board', toolName }),
    event(3, 'message_end', message(original)),
    event(4, 'pbl_learner_handoff', { toolCallId: 'answer', question: receipt, canonical: true }),
  ];
  const text = projectConversation(events, 'planner', false).flatMap((entry) =>
    entry.parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
  );
  expect(text).toEqual(same ? [original] : [original, receipt]);
});

it('retains the original message identity when a canonical recovery copies its exact text', () => {
  const response = 'Open Project files to read PLAN.md.';
  const before = [
    event(1, 'user_message', { text: 'Where is the plan?' }),
    event(2, 'message_end', message(response)),
  ];
  const original = projectConversation(before, 'planner', false)
    .flatMap((entry) => entry.parts)
    .find((part) => part.kind === 'text' && part.text === response)!;
  const recovered = projectConversation(
    [
      ...before,
      event(3, 'pbl_learner_handoff', {
        question: response,
        canonical: true,
        toolCallId: 'recovery',
      }),
    ],
    'planner',
    false,
  )
    .flatMap((entry) => entry.parts)
    .filter((part) => part.kind === 'text' && part.text === response);
  expect(recovered).toEqual([original]);
});

it.each([
  { blocks: ['The final explanation and question.'] },
  { blocks: ['The final explanation.', 'One closing question?'] },
])(
  'retains canonical receipts until separately projected history pages merge ($blocks.length blocks)',
  ({ blocks }) => {
    const draft = event(2, 'message_end', {
      ...message('An earlier draft which the committed reply replaces.'),
      pblInputId: 1,
      pblMessageId: 2,
    });
    const final = event(4, 'message_end', {
      message: { role: 'assistant', content: blocks.map((text) => ({ type: 'text', text })) },
      pblInputId: 1,
      pblMessageId: 4,
    });
    const receipt = event(5, 'pbl_learner_handoff', {
      question: blocks.join('\n'),
      canonical: true,
      toolCallId: 'page-receipt',
      pblInputId: 1,
    });
    const project = (events: PersistedAgentSessionEvent[], history: boolean) =>
      projectConversation(events, 'planner', false, undefined, history);
    const pages = [project([draft], true), project([final, receipt], true)];
    const saved = structuredClone(pages);
    const texts = (entries: ReturnType<typeof projectConversation>) =>
      entries
        .flatMap((e) => e.parts)
        .filter((p) => p.kind === 'text')
        .map((p) => p.text);
    expect(texts(mergeConversationHistory(pages))).toEqual(
      texts(project([draft, final, receipt], false)),
    );
    expect(texts(mergeConversationHistory(pages))).toEqual([blocks.join('\n')]);
    expect(pages).toEqual(saved);
  },
);

it.each([
  [
    'wb_draw_text',
    { content: 'Compare the two routes through the application' },
    'text',
    'Compare the two routes through the application'.slice(0, 24),
  ],
  [
    'wb_draw_table',
    {
      data: [
        ['Choice', 'Result'],
        ['a', 'b'],
      ],
    },
    'table',
    'Choice / Result',
  ],
  ['wb_draw_code', { code: 'print(1)\nprint(2)', fileName: 'main.py' }, 'code', 'main.py'],
  ['wb_draw_code', { code: 'print(1)\nprint(2)' }, 'code', 'print(1)'],
  ['wb_draw_shape', {}, 'shape', ''],
  ['wb_draw_line', {}, 'line', ''],
  ['wb_draw_latex', {}, 'latex', ''],
  ['wb_draw_chart', {}, 'chart', ''],
  ['wb_edit_code', {}, 'edit', ''],
  ['wb_delete', {}, 'delete', ''],
  ['wb_clear', {}, 'clear', ''],
  ['wb_read', {}, 'read', ''],
])(
  'projects %s as a board part with learner display and committed sequence',
  (toolName, args, op, label) => {
    const start = event(1, 'tool_execution_start', { toolCallId: 'call', toolName, args });
    const end = event(2, 'tool_execution_end', {
      toolCallId: 'call',
      toolName,
      result: { details: { ok: true, lastSeq: 0 } },
    });
    const entries = projectConversation([start, end], 'discussion', false);
    expect(entries[0].parts[0]).toMatchObject({
      kind: 'tool',
      action: 'board',
      status: 'succeeded',
      display: { op, label, seq: 0 },
    });
    expect(projectConversation([start], 'discussion', true)[0].parts[0]).toMatchObject({
      action: 'board',
      display: { op, label, seq: null },
    });
    expect(
      projectConversation(
        [start, { ...end, data: { ...(end.data as object), isError: true } }],
        'discussion',
        false,
      )[0].parts[0],
    ).toMatchObject({ status: 'failed', display: { seq: null } });
  },
);

it.each([
  ['Which boundary will you check?', 'Which boundary will you check?', true],
  [
    'Switch to Preview and run it. Which boundary will you check?',
    'Where would you check the handoff?',
    false,
  ],
  ['先切换到作品并点一次运行，你再说说要选哪一条分支？', '空列表走哪一条分支？', false],
  ['Look closely at the boundary.', 'Which boundary will you check?', false],
])(
  'reconciles a legacy board review with its own speaking slot: %s',
  (spoken, registered, replace) => {
    const review = {
      type: 'toolCall',
      name: 'request_skill_review',
      id: 'review',
      arguments: { response: registered },
    };
    const events = [
      event(1, 'user_message', { pblOpening: true }),
      event(2, 'message_end', message('Follow the two arrows.')),
      event(3, 'tool_execution_end', { toolCallId: 'board', toolName: 'wb_draw_text' }),
      event(4, 'message_end', {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'The second arrow carries the result.\n\n' + spoken },
            review,
          ],
        },
      }),
      event(5, 'tool_execution_start', {
        toolCallId: 'review',
        toolName: review.name,
        args: review.arguments,
      }),
      event(6, 'pbl_learner_handoff', {
        question: registered,
        toolCallId: 'review',
        canonical: true,
      }),
    ];
    const parts = projectConversation(events, 'planner', false).flatMap((e) => e.parts);
    expect(parts.filter((p) => p.kind === 'text').map((p) => p.text)).toEqual([
      'Follow the two arrows.',
      'The second arrow carries the result.\n\n' + spoken,
      ...(replace ? [] : [registered]),
    ]);
    expect(parts.filter((p) => p.kind === 'tool')).toHaveLength(2);
  },
);

it.each([
  [
    'Read PLAN.md first.',
    'Check handlers.ts before choosing.',
    'Check handlers.ts before choosing.',
  ],
  ['先打开 PLAN.md。', '先打开 PLAN.md。对照第七行。', '对照第七行。'],
  ['Read PLAN.md. Open src/a.ts.', 'Read PLAN.md. Open src/b.ts.', 'Open src/b.ts.'],
  ['Check 4.2 first.', 'Check 4.25 first.', 'Check 4.25 first.'],
  ['Run `echo "A. B"`.', 'Run `echo "A. C"`.', 'Run `echo "A. C"`.'],
])(
  'keeps unique instructions in a live or paginated old board review (%s; %s)',
  (before, after, newDirections) => {
    const id = 'review';
    const question = 'Which branch would you choose?';
    const original = before + '\n\n' + question;
    const registered = after + '\n\n' + question;
    const events = [
      event(1, 'user_message', { pblOpening: true }),
      event(2, 'tool_execution_end', { toolCallId: 'board', toolName: 'wb_open' }),
      event(3, 'message_end', {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: original },
            {
              type: 'toolCall',
              id,
              name: 'request_skill_review',
              arguments: { response: registered },
            },
          ],
        },
      }),
      event(4, 'pbl_learner_handoff', {
        toolCallId: id,
        question: registered,
        canonical: true,
        pblInputId: 1,
      }),
      event(5, 'session_end', { status: 'succeeded', pblInputId: 1 }),
    ];
    const live = projectConversation(events, 'planner', false);
    const pages = [events.slice(0, 3), events.slice(3)].map((page) =>
      projectConversation(page, 'planner', false, undefined, true),
    );
    for (const view of [live, mergeConversationHistory(pages)]) {
      expect(
        view.flatMap((e) => e.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : []))),
      ).toEqual([original, newDirections]);
      const speech = view.flatMap((entry) =>
        narrationSteps(entry).flatMap((step) => (step.kind === 'say' ? [step.text] : [])),
      );
      expect(speech).toEqual([spokenText(original), spokenText(newDirections)]);
      expect(recoveredReviewSpeech(view.at(-1))?.text).toBe(spokenText(registered));
    }
  },
);

it.each(['same attempt', 'retry', 'legacy retry'] as const)(
  'keeps the added hint and pending question at rest after %s without voicing the question again',
  (mode) => {
    const question = 'Which file should we inspect?';
    const hints = ['Open the network tab.', 'Check the response first.'];
    const before = [
      event(1, 'user_message', { text: 'I am ready.' }),
      event(2, 'message_end', {
        message: { ...message(question).message, stopReason: 'stop', timestamp: 10 },
        pblInputId: 1,
      }),
      event(3, 'session_interrupted', { pblInputId: 1 }),
    ];
    const after = [
      event(4, 'session_resumed', { pblInputId: 1 }, 2),
      event(
        5,
        'message_end',
        {
          pblInputId: 1,
          message: {
            role: 'assistant',
            timestamp: 20,
            stopReason: 'toolUse',
            pblRetainedReview: true,
            ...(mode === 'legacy retry' ? {} : { pblReviewSourceAt: 10 }),
            content: [
              ...hints.map((text) => ({ type: 'text', text })),
              { type: 'toolCall', name: 'request_skill_review', id: 'register', arguments: {} },
            ],
          },
        },
        2,
      ),
      ...(mode === 'same attempt'
        ? []
        : [
            event(6, 'session_interrupted', { pblInputId: 1 }, 2),
            event(7, 'session_resumed', { pblInputId: 1 }, 3),
          ]),
      event(
        8,
        'pbl_learner_handoff',
        {
          toolCallId: mode === 'same attempt' ? 'register' : 'register-again',
          question,
          spokenAt: 10,
          pblInputId: 1,
        },
        mode === 'same attempt' ? 2 : 3,
      ),
      event(
        9,
        'session_end',
        { status: 'succeeded', pblInputId: 1 },
        mode === 'same attempt' ? 2 : 3,
      ),
    ];
    const page = (events: typeof before) =>
      projectConversation(events, 'planner', false, undefined, true);
    if (mode === 'legacy retry') {
      const partial = mergeConversationHistory([page(after)]);
      // The old attempt's hint is still readable, but a page lacking its source
      // cannot prove that it belongs to the later registration.
      expect(recoveredReviewSpeech(partial.at(-1))?.text).toBe(question);
      expect(
        partial
          .flatMap((entry) => entry.parts)
          .filter((part) => part.kind === 'text')
          .map((part) => part.text),
      ).toEqual([...hints, question]);
    }
    for (const view of [
      projectConversation([...before, ...after], 'planner', false),
      ...(mode !== 'legacy retry' ? [mergeConversationHistory([page(after)])] : []),
      mergeConversationHistory([page(before), page(after)]),
      mergeConversationHistory([page(before), page(after.slice(0, 2)), page(after.slice(2))]),
    ]) {
      const settled = view.at(-1)!;
      expect(recoveredReviewSpeech(settled)?.text).toBe([...hints, question].join('\n\n'));
      expect(recoveredReviewSpeech({ ...settled, status: 'running' })).toBeUndefined();
      const played = view.flatMap((entry) =>
        entry.speaker !== 'user'
          ? narrationSteps(entry).flatMap((step) => (step.kind === 'say' ? [step.text] : []))
          : [],
      );
      expect(played.slice(-hints.length)).toEqual(hints);
      for (const hint of hints) expect(played.filter((text) => text === hint)).toHaveLength(1);
    }
  },
);

it('attaches a recovered hint only to the same role session, learner input and original question', () => {
  const entry = (
    scope: string,
    inputId: number,
    part: LearningConversationEntry['parts'][number],
  ): LearningConversationEntry => ({
    id: `pbl-role-${scope}:${part.id}`,
    inputId,
    speaker: 'planner',
    status: 'succeeded',
    parts: [part],
  });
  const hint = entry('first', 1, {
    kind: 'text',
    id: 'hint',
    messageId: 20,
    spokenAt: 20,
    supplementsReview: 10,
    text: 'Look at the response.',
  });
  const receipt = (scope: string, input: number, at: number) =>
    entry(scope, input, {
      kind: 'text',
      id: 'question-3-register',
      spokenAt: at,
      text: 'Which file?',
    });
  for (const other of [
    receipt('second', 1, 10),
    receipt('first', 2, 10),
    receipt('first', 1, 30),
  ]) {
    expect(mergeConversationHistory([[hint], [other]]).at(-1)?.restingHandoff).toBeUndefined();
  }
  const actual = mergeConversationHistory([[hint], [receipt('first', 1, 10)]]).at(-1);
  expect(actual?.restingHandoff).toBe('Look at the response.\n\nWhich file?');
});

describe.each(['request_skill_review', 'respond_to_learner', 'request_learner_help'])(
  '%s recovery',
  (toolName) => {
    it.each([true, false])(
      'restores the source across attempts and pages without replay (SDK: %s)',
      (sdk) => {
        const question = '请说说你会先核对哪一步。';
        const block = '先读 PLAN.md。\n\n' + question;
        const delivery = toolName === 'request_skill_review' ? question : block;
        const start = [
          event(1, 'user_message', { pblOpening: true }),
          event(2, 'message_end', {
            message: { ...message('An example: ' + question).message, timestamp: 12 },
          }),
        ];
        const source = event(3, 'message_end', {
          message: { ...message(block).message, timestamp: 18 },
          pblInputId: 1,
        });
        const recovery = [
          event(4, 'session_interrupted', { pblInputId: 1 }),
          event(5, 'session_resumed', { pblInputId: 1 }, 2),
          event(
            6,
            'pbl_learner_handoff',
            { toolCallId: 'recovered', question: delivery, spokenAt: 18, pblInputId: 1 },
            2,
          ),
          ...(sdk
            ? [
                event(
                  7,
                  'tool_execution_end',
                  {
                    toolCallId: 'recovered',
                    toolName,
                    pblInputId: 1,
                    result: {
                      content: [
                        {
                          type: 'text',
                          text: JSON.stringify({
                            [toolName === 'respond_to_learner' ? 'response' : 'question']: delivery,
                            spokenAt: 18,
                          }),
                        },
                      ],
                    },
                  },
                  2,
                ),
              ]
            : []),
          event(8, 'session_end', { status: 'succeeded', pblInputId: 1 }, 2),
        ];
        const texts = (view: LearningConversationEntry[]) =>
          view.flatMap((e) => e.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])));
        const project = (page: typeof start) =>
          projectConversation(page, 'planner', false, undefined, true);
        const withoutSource = mergeConversationHistory([project(start), project(recovery)]);
        expect(recoveredReviewSpeech(withoutSource.at(-1))?.text).toBe(delivery);
        expect(texts(withoutSource)).toEqual(['An example: ' + question, delivery]);
        for (const view of [
          projectConversation([...start, source, ...recovery], 'planner', false),
          mergeConversationHistory([project(start), project([source]), project(recovery)]),
        ]) {
          expect(texts(view)).toEqual(['An example: ' + question, block]);
          const settled = view.at(-1)!;
          expect(recoveredReviewSpeech(settled)?.text).toBe(delivery);
          expect(narrationSteps(settled).some((step) => step.kind === 'say')).toBe(false);
          expect(recoveredReviewSpeech({ ...settled, status: 'running' })).toBeUndefined();
        }
      },
    );
  },
);

it('pairs an old tool-only recovery with its completed stop across pages, but never across a file operation', () => {
  const speech = 'Open the plan. Which branch will you check?';
  const detail = 'Check handlers.ts before deciding.';
  const question = detail + '\n\nWhich branch will you check?';
  const receipt = {
    toolCallId: 'register',
    toolName: 'request_skill_review',
    result: { content: [{ type: 'text', text: JSON.stringify({ question }) }] },
    pblInputId: 1,
  };
  const prior = [
    event(1, 'user_message', { pblOpening: true }),
    event(2, 'message_end', { message: { ...message(speech).message, stopReason: 'stop' } }),
  ];
  const after = [
    event(5, 'tool_execution_end', receipt, 2),
    event(6, 'session_end', { status: 'succeeded', pblInputId: 1 }, 2),
  ];
  for (const interveningRead of [false, true]) {
    const middle = interveningRead
      ? [
          event(3, 'tool_execution_end', {
            toolCallId: 'file',
            toolName: 'read_file',
            pblInputId: 1,
          }),
        ]
      : [];
    const pages = [prior, middle, after].map((page) =>
      projectConversation(page, 'planner', false, undefined, true),
    );
    const result = mergeConversationHistory(pages).flatMap((e) =>
      e.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])),
    );
    expect(result).toEqual([speech, interveningRead ? question : detail]);
  }
});

describe('a reply that is ordinary text', () => {
  const text = (value: string) => ({ type: 'text', text: value });
  const toolCall = (id: string, name: string, args: object = {}) => ({
    type: 'toolCall',
    id,
    name,
    arguments: args,
  });
  /** One finished model message. Its seq doubles as the anchor a history page stamps on it. */
  const said = (id: number, content: unknown[], stopReason = 'stop', attempt = 1) =>
    event(
      id,
      'message_end',
      {
        message: { role: 'assistant', content, stopReason, timestamp: id * 10 },
        pblMessageId: id,
        pblInputId: 2,
      },
      attempt,
    );
  const ran = (id: number, name: string, callId: string, args: object, result: object = {}) => [
    event(id, 'tool_execution_start', { toolName: name, toolCallId: callId, args, pblInputId: 2 }),
    event(id + 1, 'tool_execution_end', {
      toolName: name,
      toolCallId: callId,
      result,
      pblInputId: 2,
    }),
  ];
  const boundary = {
    milestoneId: 'greeting',
    milestoneTitle: 'A friendly greeting',
    milestoneIndex: 0,
    stageIndex: 0,
    step: 'teaching',
    total: 7,
  };
  const projectBoardPages = (
    earlier: PersistedAgentSessionEvent[],
    later: PersistedAgentSessionEvent[],
  ) => {
    const project = (events: PersistedAgentSessionEvent[]) =>
      projectConversation(
        events.map((e) => ({ ...e, data: { ...(e.data as object), pblSourceReply: 'turn-2' } })),
        'planner',
        false,
      );
    return [
      project([...earlier, ...later]),
      mergeConversationHistory([project(earlier), project(later)]),
    ];
  };
  it.each([
    { modelMessage: 2, order: ['tool-1-a', 'tool-1-b'] },
    { modelMessage: 7, order: ['tool-1-b', 'tool-1-a'] },
  ])(
    'orders receipts against their first model message ($modelMessage)',
    ({ modelMessage, order }) => {
      const receipts = [...ran(3, 'wb_draw_text', 'b', {}), ...ran(5, 'wb_draw_text', 'a', {})];
      const explanation = event(7, 'message_end', {
        pblInputId: 2,
        pblMessageId: modelMessage,
        message: {
          role: 'assistant',
          content: [
            toolCall('a', 'wb_draw_text'),
            toolCall('b', 'wb_draw_text'),
            text('Both boxes.'),
          ],
        },
      });
      for (const view of projectBoardPages(receipts, [explanation])) {
        expect(view[0].parts.map((p) => p.id)).toEqual([...order, `text-${modelMessage}-2`]);
      }
    },
  );
  it('does not borrow a previous drawing or a different tool for a new card across pages', () => {
    const draw = toolCall('box', 'wb_draw_text');
    const thought = { type: 'thinking', thinking: 'Plan' };
    const original = [said(2, [thought, draw]), ...ran(3, draw.name, draw.id, {})];
    const replay = said(5, [thought, draw, text('Next.')]);
    for (const later of [
      [replay],
      [replay, ...ran(6, draw.name, draw.id, {})],
      [said(5, [thought, toolCall('new', draw.name)]), ...ran(6, 'wb_close', 'new', {})],
    ]) {
      for (const view of projectBoardPages(original, later)) {
        const { parts } = view[0]!;
        expect(parts.filter((p) => p.kind === 'thinking')).toHaveLength(2);
        expect([...thinkingReceipts(parts).keys()]).toEqual(['thinking-2-0']);
      }
    }
  });

  it.each([true, false])(
    'keeps a replayed drawing at its first position (followed by text: %s)',
    (withText) => {
      const draw = toolCall('box', 'wb_draw_text');
      const close = toolCall('close', 'wb_close');
      const receipt = { details: { committedSeq: 0, lastSeq: 0 } };
      const original = [
        said(2, withText ? [draw, text('The first box.')] : [draw]),
        ...ran(3, draw.name, draw.id, {}, receipt),
        said(5, [close, text('Return to the editor.')]),
        ...ran(6, close.name, close.id, {}),
      ];
      const replay = [
        said(8, [draw, text('One more remark.')]),
        ...ran(9, draw.name, draw.id, {}, receipt),
      ];
      for (const view of projectBoardPages(original, replay)) {
        const ids = [
          'tool-1-box',
          ...(withText ? ['text-2-1'] : []),
          'tool-1-close',
          'text-5-1',
          'text-8-1',
        ];
        expect(view[0].parts.map((p) => p.id)).toEqual(ids);
        expect(narrationSteps(view[0]).map((step) => step.id)).toEqual(ids);
        expect(settledBoardCue(view)?.show).toBe(false);
      }
    },
  );
  it.each([{ label: 'Greeting preview' }, { selector: '#greeting' }])(
    'replays a successful preview pointer through speech and clears it on board close (%o)',
    (location) => {
      const target = { ...location, pointer: 'laser' };
      const entries = projectConversation(
        [
          event(2, 'user_message', { pblOpening: true }),
          ...ran(3, 'point_at_preview', 'point', target),
          said(5, [text('Look at the highlighted greeting.')]),
          ...ran(6, 'wb_close', 'close', {}),
          event(8, 'session_end', { status: 'succeeded', pblInputId: 2 }),
        ],
        'discussion',
        false,
      );
      const steps = narrationSteps(entries[0]!);
      expect(steps.map((step) => step.kind)).toEqual(['point', 'say', 'board']);
      expect(steps[0]).toMatchObject({
        kind: 'point',
        target,
        tool: { display: { label: 'label' in location ? location.label : location.selector } },
      });
      expect(pointerAt(steps, 1)?.target).toEqual(target);
      expect(pointerAt(steps, 2)).toBeUndefined();
    },
  );
  const options = ['Formatted string', 'Concatenation'];
  const opening = 'Start with the goal for this step.';
  const pointing = 'Next, look at the highlighted line.';
  const closing = 'This line adds the name to the greeting. Which approach would you like to try?';
  // A tutor opens a step at the whiteboard: it speaks, draws, reads, points, and offers replies.
  const turn = [
    event(1, 'pbl_stage_entered', boundary),
    event(2, 'user_message', { text: 'The learner entered this step.', pblOpening: true }),
    event(3, 'session_start', { pblInputId: 2 }),
    said(
      4,
      [
        { type: 'thinking', thinking: 'Start from the goal.' },
        text(opening),
        toolCall('draw', 'wb_draw_text', { content: 'Goal' }),
      ],
      'toolUse',
    ),
    ...ran(
      5,
      'wb_draw_text',
      'draw',
      { content: 'Goal' },
      {
        details: { ok: true, lastSeq: 0, elements: [{ id: 'goal' }] },
      },
    ),
    said(
      7,
      [text(pointing), toolCall('read', 'read_file', { path: 'src/greeting.py' })],
      'toolUse',
    ),
    ...ran(8, 'read_file', 'read', { path: 'src/greeting.py' }),
    said(
      10,
      [toolCall('point', 'point_at_code', { path: 'src/greeting.py', startLine: 3 })],
      'toolUse',
    ),
    ...ran(11, 'point_at_code', 'point', {
      path: 'src/greeting.py',
      startLine: 3,
      pointer: 'laser',
    }),
    said(13, [text(closing), toolCall('cue', 'cue_user', { options })], 'toolUse'),
    ...ran(14, 'cue_user', 'cue', { options }, { content: [text(JSON.stringify({ options }))] }),
    event(16, 'session_end', { status: 'succeeded', pblInputId: 2 }),
  ];
  const live = () => projectConversation(turn, 'discussion', false, 'succeeded');
  const paged = () =>
    mergeConversationHistory(
      [turn.slice(0, 4), turn.slice(4, 9), turn.slice(9)].map((page) =>
        projectConversation(page, 'discussion', false, undefined, true),
      ),
    ).filter((entry) => entry.parts.length || entry.boundary);
  const instruction = 'Click Enter discussion.';
  const afterMention = { label: 'Enter discussion', confirmation: 'This step is complete.' };

  it.each([
    ['live', live],
    ['paged history', paged],
  ])('projects words and content tools in the order they happened (%s)', (_view, project) => {
    const entries = project();
    // The host's wake-up is not something the learner said. A history page holds its own
    // fragment of the reply, so the reply may arrive as more than one entry.
    expect(entries.every((entry) => entry.speaker === 'discussion')).toBe(true);
    expect(entries[0]!.boundary).toEqual(boundary);
    expect(entries.slice(1).some((entry) => entry.boundary)).toBe(false);
    expect(JSON.stringify(entries)).not.toContain('The learner entered this step.');
    const parts = entries.slice(1).flatMap((entry) => entry.parts);
    expect(parts.map((part) => (part.kind === 'tool' ? part.name : part.kind))).toEqual([
      'thinking',
      'text',
      'wb_draw_text',
      'text',
      'read_file',
      'point_at_code',
      'text',
      'cue_user',
    ]);
    expect(parts.flatMap((part) => (part.kind === 'text' ? [part.text] : []))).toEqual([
      opening,
      pointing,
      closing,
    ]);
    const tools = parts.filter((part) => part.kind === 'tool');
    expect(tools.map((tool) => [tool.action, tool.status])).toEqual([
      ['board', 'succeeded'],
      ['read', 'succeeded'],
      ['board', 'succeeded'],
      ['tool', 'succeeded'],
    ]);
    expect(tools[0]).toMatchObject({
      display: { op: 'text', label: 'Goal', seq: 0, ids: ['goal'] },
    });
    expect(tools[2]).toMatchObject({
      display: { op: 'point', target: { path: 'src/greeting.py', line: 3, pointer: 'laser' } },
    });
    expect(tools[3]).toMatchObject({ args: { options } });
    // Every word is the model's own message: nothing is a receipt standing in for speech.
    for (const part of parts) {
      expect(part.id.startsWith('question-')).toBe(false);
      if (part.kind === 'text') {
        expect(part).not.toHaveProperty('canonical');
        expect(part).not.toHaveProperty('reviewReceiptId');
        expect(part).not.toHaveProperty('supplementsReview');
      } else if (part.kind === 'tool') {
        expect(['review', 'complete', 'skill']).not.toContain(part.action);
        expect(part).not.toHaveProperty('readyForStudentConfirmation');
        expect(part).not.toHaveProperty('projectCompleted');
        expect(part).not.toHaveProperty('acknowledgeResponse');
        expect(part.recovered).toBe(false);
      }
    }
    for (const entry of entries) expect(entry.restingHandoff).toBeUndefined();
  });

  it('settles the reply as one turn owned by its input', () => {
    const [, reply, ...rest] = live();
    expect(rest).toEqual([]);
    expect(reply).toMatchObject({ speaker: 'discussion', status: 'succeeded', inputId: 2 });
    expect(reply!.failure).toBeUndefined();
    expect(reply!.omitted).toBeUndefined();
  });

  it('updates the active teaching turn while its reply is streaming', () => {
    const streaming = [
      ...turn.slice(0, 4),
      event(5, 'message_start', { message: { role: 'assistant', content: [] } }),
      event(6, 'message_update', { message: { role: 'assistant', content: [text('Next, look')] } }),
    ];
    const entries = projectConversation(streaming, 'discussion', true, 'running');
    expect(entries.at(-1)).toMatchObject({ status: 'running' });
    expect(entries.at(-1)!.parts.at(-1)).toMatchObject({ text: 'Next, look', streaming: true });
  });

  it.each([
    ['live', live],
    ['paged history', paged],
  ])('tells the reply as it was given and adds nothing at its end (%s)', (_view, project) => {
    const replies = project().filter((entry) => !entry.boundary);
    const steps = replies.flatMap((entry) => narrationSteps(entry, instruction, afterMention));
    // Thinking is never told; each word and each action keeps its place.
    expect(steps.map((step) => step.kind)).toEqual([
      'say',
      'board',
      'say',
      'tool',
      'point',
      'say',
      'tool',
    ]);
    expect(steps.flatMap((step) => (step.kind === 'say' ? [step.text] : []))).toEqual([
      opening,
      pointing,
      closing,
    ]);
    expect(steps[1]).toMatchObject({ kind: 'board', ids: ['goal'], show: true });
    expect(steps[4]).toMatchObject({ kind: 'point', target: { path: 'src/greeting.py', line: 3 } });
    // The pointer is held through the sentence that follows it.
    if (replies.length === 1) expect(pointerAt(steps, 5)).toMatchObject({ kind: 'point' });
    // No step tool was called, so no next-step sentence is spoken and none is acknowledged.
    expect(steps.some((step) => step.id.endsWith(':continue'))).toBe(false);
    expect(steps.some((step) => step.kind === 'say' && 'acknowledgement' in step)).toBe(false);
    for (const entry of replies) {
      expect(completionHandoff(entry, instruction, afterMention)).toBeUndefined();
      const told = narrationSteps(entry, instruction, afterMention);
      expect(acknowledgeSilentCompletion(told, 'Thanks, noted.')).toBe(told);
      // The bubble rests on what was said, not on a recovered question.
      expect(recoveredReviewSpeech(entry)).toBeUndefined();
    }
  });

  it('adds no next-step sentence even when the tutor names the button itself', () => {
    const named = [
      event(1, 'user_message', { text: 'I think I get it.' }),
      event(2, 'session_resumed', {}),
      said(3, [text('Good. When you are ready, click **Enter discussion**.')]),
      event(4, 'session_end', { status: 'succeeded' }),
    ];
    const reply = projectConversation(named, 'discussion', false).at(-1)!;
    expect(
      narrationSteps(reply, instruction, afterMention).map((step) =>
        step.kind === 'say' ? step.text : step.kind,
      ),
    ).toEqual(['Good. When you are ready, click Enter discussion.']);
  });

  it('offers the replies the tutor ended with, until the learner answers', () => {
    const entries = live();
    expect(suggestedReplies(entries)).toEqual(options);
    const answered = projectConversation(
      [...turn, event(17, 'user_message', { text: 'Formatted string' })],
      'discussion',
      true,
      'queued',
    );
    expect(suggestedReplies(answered)).toEqual([]);
  });

  it('keeps a plain answer to a learner message as one bubble of text', () => {
    const answer = 'A parameter names an input to a function.';
    const events = [
      event(1, 'user_message', { text: 'What is a parameter?' }),
      event(2, 'session_resumed', {}),
      event(3, 'message_start', { message: { role: 'assistant', content: [] } }),
      event(4, 'message_update', {
        message: { role: 'assistant', content: [text('A parameter names')] },
      }),
      event(5, 'message_end', {
        message: { role: 'assistant', content: [text(answer)], stopReason: 'stop' },
      }),
      event(6, 'session_end', { status: 'succeeded' }),
    ];
    const entries = projectConversation(events, 'discussion', false, 'succeeded');
    expect(entries.map((entry) => entry.speaker)).toEqual(['user', 'discussion']);
    const reply = entries[1]!;
    expect(reply.parts).toHaveLength(1);
    expect(reply.parts[0]).toMatchObject({ kind: 'text', id: 'text-3-0', text: answer });
    expect(reply.parts[0]).toMatchObject({ streaming: false });
    expect(narrationSteps(reply, instruction).map((step) => step.kind)).toEqual(['say']);
    expect(suggestedReplies(entries)).toEqual([]);
  });

  it('shows one reply when an empty first attempt was given one more pass', () => {
    const events = [
      event(1, 'user_message', { text: 'Help me start.' }),
      event(2, 'session_start', {}),
      said(3, []),
      event(4, 'message_start', { message: { role: 'assistant', content: [] } }),
      said(5, [text('Start with the function signature.')]),
      event(6, 'session_end', { status: 'succeeded' }),
    ];
    const entries = projectConversation(events, 'discussion', false, 'succeeded');
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ status: 'succeeded', parts: [{ kind: 'text' }] });
    expect(entries[1]!.parts).toHaveLength(1);
    expect(entries[1]!.parts[0]).toMatchObject({ text: 'Start with the function signature.' });
  });

  it('keeps what was said before the work, and the work, when a plan step was continued', () => {
    const events = [
      event(1, 'user_message', { text: 'The learner entered this step.', pblOpening: true }),
      event(2, 'session_start', {}),
      said(3, [text('I will write three steps.')]),
      said(4, [toolCall('write', 'write_file', { path: 'PLAN.md', text: '1. Greet.' })], 'toolUse'),
      ...ran(5, 'write_file', 'write', { path: 'PLAN.md', text: '1. Greet.' }),
      said(7, [text('The plan is in PLAN.md.')]),
      event(8, 'session_end', { status: 'succeeded' }),
    ];
    const [reply, ...rest] = projectConversation(events, 'planner', false);
    expect(rest).toEqual([]);
    expect(reply!.parts.map((part) => (part.kind === 'tool' ? part.action : part.kind))).toEqual([
      'text',
      'write',
      'text',
    ]);
    expect(
      narrationSteps(reply!, instruction).map((step) =>
        step.kind === 'say' ? step.text : step.kind,
      ),
    ).toEqual(['I will write three steps.', 'tool', 'The plan is in PLAN.md.']);
  });

  it('does not fabricate a reply for a turn that ended without one', () => {
    const error = 'Teaching turn ended without a reply for the learner. Retry to continue.';
    const silent = [
      event(1, 'user_message', { text: 'Help me start.' }),
      event(2, 'session_start', {}),
      said(3, []),
      said(4, []),
      event(5, 'session_end', { status: 'failed', error }),
    ];
    // The failure belongs to the run banner; the conversation shows only what was said.
    expect(
      projectConversation(silent, 'discussion', false, 'failed').map((entry) => entry.speaker),
    ).toEqual(['user']);
    const thought = [
      ...silent.slice(0, 2),
      said(3, [{ type: 'thinking', thinking: 'What should I say?' }]),
      event(4, 'session_end', { status: 'failed', error }),
    ];
    const reply = projectConversation(thought, 'discussion', false, 'failed').at(-1)!;
    expect(reply).toMatchObject({ status: 'failed', failure: 'incomplete' });
    expect(reply.parts.map((part) => part.kind)).toEqual(['thinking']);
    expect(narrationSteps(reply, instruction)).toEqual([]);
    expect(JSON.stringify(reply)).not.toContain('Retry to continue');
  });
});

describe('reading replies recorded by the earlier protocol', () => {
  const receipt = (value: object) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const handoff = (id: number, data: object, attempt = 1) => ({
    id,
    attempt,
    type: 'pbl_learner_handoff',
    data,
  });
  const ended = (id: number, toolName: string, data: object, attempt = 1) => ({
    id,
    attempt,
    type: 'tool_execution_end',
    data: { toolName, toolCallId: `call-${id}`, ...data },
  });

  it('reads a handoff event as the reply it published', () => {
    const questions = reviewQuestions([
      handoff(1, { question: 'Which file first?' }),
      handoff(2, { question: 'Full review.', canonical: true, spokenAt: 18 }),
    ]);
    expect([...questions]).toEqual([
      [1, { text: 'Which file first?', canonical: false, spokenAt: undefined }],
      [2, { text: 'Full review.', canonical: true, spokenAt: 18 }],
    ]);
  });

  it.each([
    ['request_skill_review', { question: 'Why this choice?' }, 'Why this choice?'],
    ['request_learner_help', { question: 'What should we clarify?' }, 'What should we clarify?'],
    ['respond_to_learner', { response: 'Use Project files.' }, 'Use Project files.'],
  ])('reads the receipt of a successful %s', (toolName, value, text) => {
    expect([...reviewQuestions([ended(3, toolName, { result: receipt(value) })])]).toEqual([
      [3, { text, canonical: false, spokenAt: undefined }],
    ]);
    expect(
      reviewQuestions([ended(3, toolName, { result: receipt({ ...value, spokenAt: 12 }) })]).get(3),
    ).toMatchObject({ spokenAt: 12 });
  });

  it('prefers the committed full response of a receipt over its closing question', () => {
    const full = 'The plan follows your choice.\n\nAny changes?';
    expect(
      reviewQuestions([
        ended(4, 'request_skill_review', {
          result: receipt({ canonical: true, response: full, question: 'Any changes?' }),
        }),
      ]).get(4),
    ).toEqual({ text: full, canonical: true });
  });

  it('reads nothing from a failed call, another tool, or a record without words', () => {
    const question = { question: 'Why this choice?' };
    expect(
      reviewQuestions([
        ended(1, 'request_skill_review', { isError: true, result: receipt(question) }),
        ended(2, 'read_file', { result: receipt(question) }),
        ended(3, 'complete_stage', { result: receipt({ readyForStudentConfirmation: true }) }),
        ended(4, 'request_skill_review', { result: { content: [{ type: 'text', text: '{' }] } }),
        ended(5, 'request_skill_review', { result: receipt({ waitForStudent: true }) }),
        ended(6, 'request_skill_review', {}),
        handoff(7, { question: '  ' }),
        handoff(8, { kind: 'support' }),
        { id: 9, attempt: 1, type: 'pbl_learner_handoff', data: null },
        { id: 10, attempt: 1, type: 'message_end', data: question },
      ]).size,
    ).toBe(0);
  });

  it('counts a handoff and the receipt of the same call once, keeping the receipt', () => {
    const question = 'Which build requirement should we clarify?';
    const call = { toolCallId: 'help-1', result: receipt({ question }) };
    const published = handoff(1, { question, toolCallId: 'help-1' });
    expect([
      ...reviewQuestions([published, ended(2, 'request_learner_help', call)]).keys(),
    ]).toEqual([2]);
    // The same call id in a later attempt is another reply.
    expect([
      ...reviewQuestions([published, ended(2, 'request_learner_help', call, 2)]).keys(),
    ]).toEqual([1, 2]);
    // A crash before the receipt arrived leaves the handoff as the only record.
    expect([...reviewQuestions([published]).keys()]).toEqual([1]);
  });
});
