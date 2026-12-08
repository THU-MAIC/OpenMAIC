import { describe, expect, it, vi } from 'vitest';
import { companionActivity } from '@/components/scene-renderers/pbl/v3/companion-activity';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import { projectConversation } from '@/lib/server/pbl-v3/conversation';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';

vi.mock('server-only', () => ({}));

type View = Parameters<typeof companionActivity>[0];
type Playback = NonNullable<Parameters<typeof companionActivity>[1]>;
const sessionId = 'pbl-role-current-discussion';
const run = { status: 'running', canRetry: false, failure: null } as const;
const text = {
  kind: 'text',
  id: 'text-11-0',
  messageId: 11,
  streaming: true,
  text: 'Here',
} as const;
const thought = { ...text, kind: 'thinking', text: '' } as const;
const tool = { kind: 'tool', id: 'call', action: 'read', status: 'running' } as const;
const reply: LearningConversationEntry = {
  id: `${sessionId}:turn-10`,
  inputId: 10,
  currentStage: true,
  speaker: 'discussion',
  status: 'running',
  parts: [text],
};
const view: View = {
  role: 'discussion',
  roleRun: run,
  activeTeachingTurn: { sessionId, inputSeq: 10 },
  conversation: [reply],
};
const playback: Playback = {
  speaker: 'discussion',
  playing: true,
  paused: false,
  audio: 'playing',
  audible: true,
};

describe('current companion model activity', () => {
  it('follows the durable stream from the first empty assistant frame through the tool step', () => {
    const input = { text: 'Help me decide' };
    const thinking = { type: 'thinking', thinking: 'Comparing the options' };
    const prose = { type: 'text', text: 'Consider the audience.' };
    const message = (...content: object[]) => ({ message: { role: 'assistant', content } });
    const events: PersistedAgentSessionEvent[] = [];
    const observe = (type: string, data: object) => {
      const id = 10 + events.length;
      events.push({ id, type, data, attempt: type === 'user_message' ? 0 : 1, ts: id });
      const conversation = projectConversation(events, 'discussion', true, 'running').map(
        (entry) => ({ ...entry, id: `${sessionId}:${entry.id}`, currentStage: true as const }),
      );
      return companionActivity({ ...view, conversation }).model;
    };
    expect(observe('user_message', input)).toBe('processing');
    expect(observe('message_start', message())).toBe('processing');
    expect(observe('message_update', message(thinking))).toBe('thinking');
    expect(observe('message_update', message(thinking, prose))).toBe('replying');
    expect(observe('message_end', message(thinking, prose))).toBe('processing');
    expect(observe('tool_execution_start', { toolName: 'read_file', toolCallId: 'r' })).toBe(
      'processing',
    );
  });

  it('distinguishes a submitted request or queue from an observed reply', () => {
    expect(companionActivity({ ...view, roleRun: null }, undefined, 'begin').model).toBe(
      'preparing',
    );
    expect(companionActivity({ ...view, roleRun: { ...run, status: 'queued' } }).model).toBe(
      'preparing',
    );
    expect(companionActivity({ ...view, roleRun: null }, undefined, 'evaluate').model).toBeNull();
    expect(
      companionActivity({ ...view, roleRun: { ...run, status: 'succeeded' } }).model,
    ).toBeNull();
  });

  it('reports the live tail of the current assistant message', () => {
    const phase = (...parts: LearningConversationEntry['parts']) =>
      companionActivity({ ...view, conversation: [{ ...reply, parts }] }).model;
    expect(phase(thought)).toBe('thinking');
    expect(phase(thought, text)).toBe('replying');
    expect(phase({ ...thought, endedAt: 100 })).toBe('processing');
    expect(phase({ ...text, streaming: false })).toBe('processing');
    expect(phase({ ...text, text: '   ' })).toBe('processing');
    expect(phase({ ...text, messageId: undefined })).toBe('processing');
    expect(phase(text, tool)).toBe('processing');
    expect(phase(tool)).toBe('processing');
    expect(phase()).toBe('processing');
  });

  it('does not animate a past stage, role, session, completed reply, or superseded turn', () => {
    const activity = (...conversation: LearningConversationEntry[]) =>
      companionActivity({ ...view, conversation }).model;
    expect(activity({ ...reply, currentStage: undefined })).toBe('processing');
    expect(activity({ ...reply, speaker: 'coder' })).toBe('processing');
    expect(activity({ ...reply, id: sessionId + '-other:turn-10' })).toBe('processing');
    expect(activity({ ...reply, status: 'succeeded' })).toBe('processing');
    expect(activity(reply, { ...reply, speaker: 'user' })).toBe('processing');
    expect(companionActivity({ ...view, activeTeachingTurn: undefined }).model).toBe('processing');
  });

  it('waits for a new assistant message after a retry of the same learner input', () => {
    const retry = { ...view, activeTeachingTurn: { sessionId, inputSeq: 15 } };
    expect(companionActivity(retry).model).toBe('processing');
    expect(
      companionActivity({
        ...retry,
        conversation: [{ ...reply, inputId: 10, parts: [{ ...text, messageId: 17 }] }],
      }).model,
    ).toBe('replying');
  });
});

describe('companion narration', () => {
  it('tracks voice and pause separately from model generation, including audio draining after a reply', () => {
    expect(companionActivity(view, playback)).toEqual({ model: 'replying', narration: 'speaking' });
    expect(companionActivity({ ...view, roleRun: null }, playback)).toEqual({
      model: null,
      narration: 'speaking',
    });
    expect(companionActivity(view, { ...playback, paused: true }).narration).toBe('paused');
    expect(
      companionActivity(view, { ...playback, audible: false, audio: 'idle', paused: true })
        .narration,
    ).toBe('paused');
  });

  it('does not confuse a visual playhead, enabled volume, preparing audio, or past audio with speech', () => {
    for (const change of [
      { audio: 'idle' },
      { audio: 'generating' },
      { audible: false },
      { playing: false },
      { playing: false, paused: true },
      { speaker: 'mentor' },
    ] satisfies Partial<Playback>[]) {
      expect(companionActivity(view, { ...playback, ...change }).narration).toBeNull();
    }
    expect(
      companionActivity(view, { ...playback, audio: 'generating', retryingNarration: true })
        .narration,
    ).toBe('retryingSpeech');
    expect(companionActivity(view).narration).toBeNull();
  });
});
