import type { AgentEvent, AgentTool } from '@earendil-works/pi-agent-core';
import { RuntimeAppendConflictError } from '@openmaic/storage';
import { describe, expect, it, vi } from 'vitest';

import { createToolObserver } from '@/lib/agent/runtime/tool-observer';
import {
  buildNativeWhiteboardTools,
  RehearsalTooLarge,
} from '@/lib/chat/pi/tools/native-whiteboard';
import { createNativeWhiteboardObservation } from '@/lib/chat/pi/whiteboard-observation';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import { createWhiteboardRehearsal } from '@/lib/server/native-chat/whiteboard-rehearsal';
import { applyWhiteboardRuntimeOperation } from '@/lib/whiteboard/runtime/fold';
import {
  WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
  WhiteboardRuntimeNoChangeError,
  type FoldedWhiteboardRuntimeState,
  type WhiteboardRuntimePayloadV1,
} from '@/lib/whiteboard/runtime/types';

const STAGE = 'stage-1';
const SESSION = 'whiteboard:stage-1:learner-1';
const EMPTY: FoldedWhiteboardRuntimeState = { sessionId: null, whiteboard: null, lastSeq: null };

const teacher: AgentConfig = {
  id: 'teacher-1',
  name: 'Teacher',
  role: 'teacher',
  persona: 'Teach clearly.',
  avatar: '',
  color: '#3366ff',
  allowedActions: [
    'wb_open',
    'wb_draw_text',
    'wb_draw_code',
    'wb_delete',
    'wb_clear',
    'wb_edit_code',
    'wb_close',
  ],
  priority: 10,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  isDefault: true,
};

function addPayload(id: string, content = id): WhiteboardRuntimePayloadV1 {
  return {
    payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
    operationId: `op-${id}`,
    operation: {
      kind: 'element_added',
      element: {
        id: `el-${id}`,
        type: 'code',
        language: 'python',
        lines: [{ id: `line-${id}`, content }],
        showLineNumbers: true,
        fontSize: 14,
        left: 0,
        top: 0,
        width: 500,
        height: 300,
        rotate: 0,
      },
    },
  };
}

async function existingBase(): Promise<FoldedWhiteboardRuntimeState> {
  const whiteboard = await applyWhiteboardRuntimeOperation(
    SESSION,
    null,
    addPayload('base').operation,
  );
  return { sessionId: SESSION, whiteboard, lastSeq: 4 };
}

function rehearsal(
  base: FoldedWhiteboardRuntimeState = EMPTY,
  record: (payload: WhiteboardRuntimePayloadV1) => Promise<void> = async () => {},
) {
  const recorded: WhiteboardRuntimePayloadV1[] = [];
  const recordSpy = vi.fn(async (payload: WhiteboardRuntimePayloadV1) => {
    await record(payload);
    recorded.push(payload);
  });
  const service = createWhiteboardRehearsal({
    stageId: STAGE,
    sessionId: SESSION,
    base,
    record: recordSpy,
  });
  return { service, recorded, record: recordSpy };
}

function tools(
  service: ReturnType<typeof rehearsal>['service'],
  observedLastSeq: number | null,
  send = vi.fn(async () => {}),
) {
  const observation = createNativeWhiteboardObservation();
  observation.startRequest(observedLastSeq);
  const list = buildNativeWhiteboardTools({
    agent: teacher,
    messageId: 'message-1',
    send,
    service,
    stageId: STAGE,
    requestStartWhiteboardOpen: true,
    requestStartManualVisibilityRevision: 0,
    observation,
  });
  const tool = (name: string) => list.find((candidate) => candidate.name === name)!;
  return { list, tool, send, observation };
}

function resultJson(result: { content: { type: string; text?: string }[] }) {
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe('createWhiteboardRehearsal', () => {
  it('reads the base under a private session identity', async () => {
    const base = await existingBase();
    const first = rehearsal(base).service;
    const second = rehearsal(base).service;
    const state = await first.read(STAGE);

    expect(first.rehearsal).toBe(true);
    expect(state.whiteboard).toEqual(base.whiteboard);
    expect(state.lastSeq).toBe(4);
    expect(state.sessionId).not.toBeNull();
    expect(state.sessionId).not.toBe(SESSION);
    expect(state.sessionId).not.toContain('learner-1');
    expect((await second.read(STAGE)).sessionId).not.toBe(state.sessionId);
    expect(await rehearsal().service.read(STAGE)).toEqual(EMPTY);
  });

  it('rejects a base from another session or stage', async () => {
    const base = await existingBase();
    expect(() =>
      createWhiteboardRehearsal({
        stageId: STAGE,
        sessionId: 'whiteboard:stage-1:other',
        base,
        record: async () => {},
      }),
    ).toThrow('WHITEBOARD_REHEARSAL_SESSION_MISMATCH');
    await expect(rehearsal(base).service.read('stage-2')).rejects.toThrow(
      'WHITEBOARD_REHEARSAL_STAGE_MISMATCH',
    );
  });

  it('derives a first board from the given session and advances only after recording', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, recorded, record } = rehearsal(EMPTY, () => gate);
    const payload = addPayload('a');

    const pending = service.append({ stageId: STAGE, expectedLastSeq: null, payload });
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    expect(await service.read(STAGE)).toEqual(EMPTY);
    release();
    const appended = await pending;

    const expected = await applyWhiteboardRuntimeOperation(SESSION, null, payload.operation);
    expect(appended).toMatchObject({ committedSeq: 0, replayed: false });
    expect(appended.state.whiteboard).toEqual(expected);
    expect(recorded).toEqual([payload]);
  });

  it('replays the exact same operation without recording it again', async () => {
    const { service, record } = rehearsal(await existingBase());
    const payload = addPayload('a');
    await service.append({ stageId: STAGE, expectedLastSeq: 4, payload });
    await service.append({ stageId: STAGE, expectedLastSeq: 5, payload: addPayload('b') });

    const replay = await service.append({ stageId: STAGE, expectedLastSeq: 4, payload });
    expect(replay).toMatchObject({ committedSeq: 5, replayed: true });
    expect(replay.state.lastSeq).toBe(6);
    expect(record).toHaveBeenCalledTimes(2);
    await expect(service.reconcileOperation(STAGE, payload)).resolves.toMatchObject({
      status: 'exact',
      committedSeq: 5,
    });

    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: 6, payload: addPayload('a', 'changed') }),
    ).rejects.toThrow('WHITEBOARD_RUNTIME_OPERATION_CONFLICT');
    await expect(
      service.reconcileOperation(STAGE, addPayload('a', 'changed')),
    ).resolves.toMatchObject({ status: 'other' });
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('checks the expected sequence and keeps no-change and invalid edits unrecorded', async () => {
    const { service, record } = rehearsal(EMPTY);
    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: 3, payload: addPayload('a') }),
    ).rejects.toBeInstanceOf(RuntimeAppendConflictError);
    await expect(
      service.append({
        stageId: STAGE,
        expectedLastSeq: null,
        payload: {
          payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
          operationId: 'op-clear',
          operation: { kind: 'elements_cleared' },
        },
      }),
    ).rejects.toBeInstanceOf(WhiteboardRuntimeNoChangeError);
    await expect(
      service.append({
        stageId: STAGE,
        expectedLastSeq: null,
        payload: { ...addPayload('a'), operationId: '' },
      }),
    ).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
    expect(await service.read(STAGE)).toEqual(EMPTY);
  });

  it('serializes concurrent appends so only one wins a sequence', async () => {
    const { service, record } = rehearsal(EMPTY, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    const results = await Promise.allSettled([
      service.append({ stageId: STAGE, expectedLastSeq: null, payload: addPayload('a') }),
      service.append({ stageId: STAGE, expectedLastSeq: null, payload: addPayload('b') }),
      service.append({ stageId: STAGE, expectedLastSeq: null, payload: addPayload('a') }),
    ]);

    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { replayed: false } });
    expect(results[1]).toMatchObject({ status: 'rejected' });
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(RuntimeAppendConflictError);
    expect(results[2]).toMatchObject({ status: 'fulfilled', value: { replayed: true } });
    expect(record).toHaveBeenCalledTimes(1);
    expect((await service.read(STAGE)).whiteboard?.elements.map((el) => el.id)).toEqual(['el-a']);
  });

  it('keeps state on a size rejection and stops accepting edits after a failed record', async () => {
    let failure: Error | undefined = new RehearsalTooLarge(40_000, 32_000);
    const { service, recorded } = rehearsal(EMPTY, async () => {
      if (failure) throw failure;
    });

    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: null, payload: addPayload('big') }),
    ).rejects.toBeInstanceOf(RehearsalTooLarge);
    expect(await service.read(STAGE)).toEqual(EMPTY);

    failure = undefined;
    await service.append({ stageId: STAGE, expectedLastSeq: null, payload: addPayload('a') });

    failure = new Error('writer unavailable');
    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: 0, payload: addPayload('b') }),
    ).rejects.toThrow('writer unavailable');
    failure = undefined;
    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: 0, payload: addPayload('c') }),
    ).rejects.toThrow('WHITEBOARD_REHEARSAL_RECORD_FAILED');
    // An edit already recorded still replays.
    await expect(
      service.append({ stageId: STAGE, expectedLastSeq: 0, payload: addPayload('a') }),
    ).resolves.toMatchObject({ replayed: true, committedSeq: 0 });
    expect(recorded.map((payload) => payload.operationId)).toEqual(['op-a']);
    expect((await service.read(STAGE)).lastSeq).toBe(0);
  });

  it('does not change the base it was given', async () => {
    const base = await existingBase();
    const snapshot = structuredClone(base);
    const { service } = rehearsal(base);
    await service.append({ stageId: STAGE, expectedLastSeq: 4, payload: addPayload('a') });
    await service.append({
      stageId: STAGE,
      expectedLastSeq: 5,
      payload: {
        payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
        operationId: 'op-clear',
        operation: { kind: 'elements_cleared' },
      },
    });
    expect(base).toEqual(snapshot);
  });
});

describe('Native whiteboard tools on a rehearsal', () => {
  it('describes and reports edits as private and pending playback', async () => {
    const { service, recorded } = rehearsal(await existingBase());
    const { list, tool, send } = tools(service, 4);

    for (const entry of list) {
      expect(entry.description).not.toMatch(/durable|authoritative/i);
    }
    expect(tool('wb_draw_text').description).toContain('rehearsed privately');

    const draw = await tool('wb_draw_text').execute('draw-1', { content: 'r', x: 1, y: 2 });
    const drawn = resultJson(draw);
    expect(draw).not.toHaveProperty('isError');
    expect(drawn).toMatchObject({ rehearsed: true, lastSeq: 5, replayed: false });
    expect(drawn.pending).toMatch(/does not see it yet/);
    expect(drawn).not.toHaveProperty('committedSeq');
    expect(draw.details).not.toHaveProperty('committedSeq');
    expect(send).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);

    const read = resultJson(await tool('wb_read').execute('read-1', {}));
    expect(read).not.toHaveProperty('durable');
    expect(read.rehearsal).toMatchObject({ exists: true, lastSeq: 5 });
    expect((read.rehearsal as { elements: unknown[] }).elements).toHaveLength(2);
  });

  it('chains sibling edits, code line edits and a clear in one reply', async () => {
    const { service, recorded } = rehearsal(EMPTY);
    const { tool } = tools(service, null);

    const code = await tool('wb_draw_code').execute('code-1', {
      language: 'python',
      code: 'x = 1\ny = 2',
      x: 0,
      y: 0,
    });
    const { element } = resultJson(code).affected as {
      element: { id: string; lines: { id: string }[] };
    };
    const edit = await tool('wb_edit_code').execute('edit-1', {
      elementId: element.id,
      operation: 'replace_lines',
      lineIds: [element.lines[1]!.id],
      content: 'y = 3',
    });
    expect(resultJson(edit)).toMatchObject({ rehearsed: true, lastSeq: 1 });
    const clear = await tool('wb_clear').execute('clear-1', {});
    expect(resultJson(clear)).toMatchObject({ rehearsed: true, lastSeq: 2 });
    expect(recorded.map((payload) => payload.operation.kind)).toEqual([
      'element_added',
      'code_lines_edited',
      'elements_cleared',
    ]);
    expect((await service.read(STAGE)).whiteboard?.elements).toEqual([]);
  });

  it('tells the model how far to shrink an edit that is too large', async () => {
    const { service } = rehearsal(EMPTY, async () => {
      throw new RehearsalTooLarge(64_000, 32_000);
    });
    const { tool, observation } = tools(service, null);

    const result = await tool('wb_draw_text').execute('draw-1', { content: 'big', x: 0, y: 0 });
    expect(result).toMatchObject({
      isError: true,
      details: { code: 'WHITEBOARD_REHEARSAL_TOO_LARGE', bytes: 64_000, limitBytes: 32_000 },
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('64000 bytes');
    expect(text).toContain('32000 bytes');
    expect(text).toContain('50%');
    expect(text).toContain('nothing was written');
    expect(observation.lastSeq()).toBeNull();
    expect(await service.read(STAGE)).toEqual(EMPTY);
  });

  it('propagates an abort raised while recording', async () => {
    const controller = new AbortController();
    const { service } = rehearsal(EMPTY, async () => {
      const error = new Error('writer revoked');
      controller.abort(error);
      throw error;
    });
    const { tool } = tools(service, null);

    await expect(
      tool('wb_draw_text').execute('draw-1', { content: 'a', x: 0, y: 0 }, controller.signal),
    ).rejects.toThrow('writer revoked');
    expect(await service.read(STAGE)).toEqual(EMPTY);
  });

  it('derives operation and element IDs from the tool attempt', async () => {
    const signal = new AbortController().signal;
    const observer = createToolObserver({ actor: 'director' }, () => {});
    const runAttempt = async (tool: AgentTool, toolCallId: string) => {
      const key = observer.nextStep();
      return observer.runStep(key, async () => {
        observer.onAgentEvent(
          { type: 'tool_execution_start', toolCallId, toolName: tool.name, args: {} } as AgentEvent,
          signal,
        );
        return observer.runToolExecution(toolCallId, tool.name, () =>
          tool.execute(toolCallId, { content: 'same', x: 0, y: 0 }),
        );
      });
    };
    const operationId = (result: { details: unknown }) =>
      (result.details as { operationId: string }).operationId;

    const { service, recorded } = rehearsal(EMPTY);
    const first = tools(service, null);
    const a = await runAttempt(first.tool('wb_draw_text'), 'provider-call');
    const second = tools(service, 0);
    const b = await runAttempt(second.tool('wb_draw_text'), 'provider-call');

    expect(resultJson(b)).toMatchObject({ rehearsed: true, replayed: false, lastSeq: 1 });
    expect(operationId(a)).not.toBe(operationId(b));
    const elementIds = recorded.map((payload) =>
      payload.operation.kind === 'element_added' ? payload.operation.element.id : null,
    );
    expect(new Set(elementIds).size).toBe(2);

    // Without an attempt the rehearsal keeps the logical ID, as the shared board does.
    const logical = await tools(rehearsal(EMPTY).service, null)
      .tool('wb_draw_text')
      .execute('provider-call', { content: 'same', x: 0, y: 0 });
    const shared = vi.fn(async () => {
      throw new Error('stop');
    });
    const durable = buildNativeWhiteboardTools({
      agent: teacher,
      messageId: 'message-1',
      send: vi.fn(async () => {}),
      service: {
        read: vi.fn(),
        append: shared,
        reconcileOperation: vi.fn(async () => ({ status: 'empty' as const, state: EMPTY })),
      },
      stageId: STAGE,
      requestStartWhiteboardOpen: true,
      requestStartManualVisibilityRevision: 0,
      observation: (() => {
        const observation = createNativeWhiteboardObservation();
        observation.startRequest(null);
        return observation;
      })(),
    }).find((candidate) => candidate.name === 'wb_draw_text')!;
    const durableResult = await runAttempt(durable, 'provider-call');
    expect(operationId(durableResult)).toBe(operationId(logical));
    expect(operationId(durableResult)).not.toBe(operationId(a));
  });
});
