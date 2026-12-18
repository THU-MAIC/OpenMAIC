import { describe, expect, it } from 'vitest';
import { presentTool } from '@/components/workbench/chat/tool-presentation';
import { requestTrack } from '@/lib/workbench/request-activity';
import {
  createInitialSessionState,
  foldEvent,
  type WorkbenchEvent,
  type WorkbenchFold,
} from '@/lib/workbench/session-store';

const args = {
  stageId: 'stage-a',
  op: 'insert',
  type: 'slide',
  title: 'Two ways to grow',
  atOrder: 3,
  content: { elements: [] },
};

function fold(...events: [string, Record<string, unknown>][]) {
  let state = createInitialSessionState() as WorkbenchFold;
  events.forEach(([type, data], index) => {
    state = foldEvent(state, {
      id: index + 1,
      seq: index + 1,
      ts: (index + 1) * 1000,
      type,
      data,
    } as unknown as WorkbenchEvent);
  });
  return state;
}

const message = (input: Record<string, unknown>, stopReason?: string) => ({
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Writing the page' },
      { type: 'toolCall', id: 'c1', name: 'edit_deck', arguments: input },
    ],
    ...(stopReason ? { stopReason } : {}),
  },
});

const open: [string, Record<string, unknown>][] = [
  ['session_start', { prompt: 'Make a course' }],
  ['message_start', { message: { role: 'assistant', content: [] } }],
];
const cards = (state: WorkbenchFold) => state.chat.filter((node) => node.kind === 'tool');

describe('a page the agent writes itself', () => {
  it('shows the page while its arguments are still streaming', () => {
    const state = fold(...open, ['message_update', message(args)]);
    expect(cards(state)).toHaveLength(1);
    expect(cards(state)[0]).toMatchObject({ toolState: 'running', toolStreaming: true });
    expect(presentTool(cards(state)[0])).toMatchObject({ subject: 'Two ways to grow' });
    const steps = requestTrack(state.chat, 'running', false)?.steps;
    expect(steps?.at(-1)).toMatchObject({ tool: 'edit_deck', order: 3 });
  });

  it('shows the page before the arguments name the operation', () => {
    const state = fold(...open, ['message_update', message({ atOrder: 3, content: {} })]);
    expect(cards(state)).toHaveLength(1);
  });

  it('is one card through streaming, execution and result', () => {
    const state = fold(
      ...open,
      ['message_update', message({ ...args, title: 'Two' })],
      ['message_update', message(args)],
      ['message_end', message(args, 'toolUse')],
      ['tool_execution_start', { toolCallId: 'c1', toolName: 'edit_deck', args }],
      ['tool_execution_end', { toolCallId: 'c1', toolName: 'edit_deck', result: { details: {} } }],
    );
    expect(cards(state)).toHaveLength(1);
    expect(cards(state)[0]).toMatchObject({ toolState: 'done', toolArgs: args });
    expect(cards(state)[0].toolStreaming).toBeUndefined();
  });

  it('links a saved page to the insert that ran, not to one still waiting', () => {
    const two = {
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: ['c1', 'c2'].map((id) => ({
          type: 'toolCall',
          id,
          name: 'edit_deck',
          arguments: args,
        })),
      },
    };
    const state = fold(
      ...open,
      ['message_update', two],
      ['message_end', two],
      ['tool_execution_start', { toolCallId: 'c1', toolName: 'edit_deck', args }],
      ['checkpoint', { tool: 'edit_deck', stageId: 'stage-a', sceneId: 'scene-1', order: 3 }],
    );
    expect(cards(state).map((node) => node.sceneId)).toEqual(['scene-1', undefined]);
  });

  it('drops the card when the message fails before the call runs', () => {
    for (const stopReason of ['error', 'aborted']) {
      const state = fold(
        ...open,
        ['message_update', message(args)],
        ['message_end', message(args, stopReason)],
      );
      expect(cards(state), stopReason).toHaveLength(0);
    }
  });

  it('leaves other page-list edits to their own card', () => {
    const rename = { stageId: 'stage-a', op: 'retitle', order: 1, title: 'New' };
    expect(cards(fold(...open, ['message_update', message(rename)]))).toHaveLength(0);
    const blank = { stageId: 'stage-a', op: 'insert', type: 'slide', title: 'Blank' };
    expect(cards(fold(...open, ['message_update', message(blank)]))).toHaveLength(0);
  });
});
