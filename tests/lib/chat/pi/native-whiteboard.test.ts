import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { PPTShapeElement } from '@openmaic/dsl';
import { BrowserRuntimeStore, RuntimeAppendConflictError } from '@openmaic/storage';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';

import { summarizeDirectorElement } from '@/lib/chat/pi/director-tail-state';
import {
  createChildTailStateTransform,
  summarizeChildElement,
} from '@/lib/chat/pi/child-tail-state';
import { buildNativeWhiteboardTools } from '@/lib/chat/pi/tools/native-whiteboard';
import { readTextMeasurements } from '@/lib/chat/pi/whiteboard-text-bounds';
import { createNativeWhiteboardObservation } from '@/lib/chat/pi/whiteboard-observation';
import { APP_RUNTIME_PAYLOAD_VALIDATORS } from '@/lib/runtime/payload-validators';
import {
  createWhiteboardRuntimeService,
  type WhiteboardRuntimeService,
} from '@/lib/whiteboard/runtime/store';
import {
  LEGACY_WHITEBOARD_SOURCE_KIND,
  WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
  WhiteboardRuntimeCodeLineIdConflictError,
  WhiteboardRuntimeCodeLineNotFoundError,
  WhiteboardRuntimeElementTypeMismatchError,
} from '@/lib/whiteboard/runtime/types';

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
    'wb_draw_shape',
    'wb_draw_chart',
    'wb_draw_latex',
    'wb_draw_table',
    'wb_draw_line',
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

/** Tools whose model last saw the board at `observedLastSeq` (an empty stage by default). */
function build(
  service: WhiteboardRuntimeService,
  send: Parameters<typeof buildNativeWhiteboardTools>[0]['send'] = vi.fn(async () => {}),
  observedLastSeq: number | null = null,
) {
  const observation = createNativeWhiteboardObservation();
  observation.startRequest(observedLastSeq);
  return {
    send,
    observation,
    tools: buildNativeWhiteboardTools({
      agent: teacher,
      messageId: 'message-1',
      send,
      service,
      stageId: 'stage-1',
      requestStartWhiteboardOpen: true,
      requestStartManualVisibilityRevision: 3,
      observation,
    }),
  };
}

function service(overrides: Partial<WhiteboardRuntimeService> = {}): WhiteboardRuntimeService {
  return {
    read: vi.fn(async () => ({ sessionId: null, whiteboard: null, lastSeq: null })),
    append: vi.fn(async (input) => {
      const operation = input.payload.operation;
      if (operation.kind !== 'element_added') throw new Error('unexpected operation');
      const element = { ...operation.element, defaultFontName: 'Canonical Font' };
      return {
        committedSeq: 0,
        replayed: false,
        state: {
          sessionId: 'runtime-session-1',
          lastSeq: 0,
          whiteboard: {
            id: 'runtime-board-1',
            viewportSize: 1000,
            viewportRatio: 0.5625,
            elements: [element],
          },
        },
      };
    }),
    reconcileOperation: vi.fn(),
    ...overrides,
  };
}

describe('Native RuntimeStore whiteboard tools', () => {
  it('uses actual allowedActions inventory and co-registers wb_read', () => {
    const names = build(service()).tools.map((tool) => tool.name);
    expect(names).toEqual([
      'wb_read',
      'wb_open',
      'wb_draw_text',
      'wb_draw_shape',
      'wb_draw_chart',
      'wb_draw_latex',
      'wb_draw_table',
      'wb_draw_line',
      'wb_draw_code',
      'wb_delete',
      'wb_clear',
      'wb_edit_code',
      'wb_close',
    ]);

    const readOnly = buildNativeWhiteboardTools({
      agent: { ...teacher, allowedActions: [] },
      messageId: 'message-1',
      send: vi.fn(),
      service: service(),
      stageId: 'stage-1',
      requestStartWhiteboardOpen: true,
      requestStartManualVisibilityRevision: 0,
      observation: createNativeWhiteboardObservation(),
    });
    expect(readOnly).toEqual([]);
  });

  it('injects the PR #1156 read/open/close control plane for a destructive-only inventory', () => {
    const tools = buildNativeWhiteboardTools({
      agent: { ...teacher, allowedActions: ['wb_delete'] },
      messageId: 'message-1',
      send: vi.fn(),
      service: service(),
      stageId: 'stage-1',
      requestStartWhiteboardOpen: true,
      requestStartManualVisibilityRevision: 0,
      observation: createNativeWhiteboardObservation(),
    });

    expect(tools.map((tool) => tool.name)).toEqual(['wb_read', 'wb_open', 'wb_delete', 'wb_close']);
  });

  it('tells every mutation tool to open first for a user-visible drawing', () => {
    const mutationTools = build(service()).tools.filter((tool) => tool.name.startsWith('wb_draw_'));

    expect(mutationTools).toHaveLength(7);
    for (const tool of mutationTools) {
      expect(tool.description).toContain(
        'For a user-visible drawing request, call wb_open before this tool',
      );
      expect(tool.description).toContain('this mutation tool never changes visibility itself');
    }
  });

  it.each([null, 0] as const)(
    'reads lastSeq=%s without falsy coercion, reports it for the next request, and keeps closed visibility non-blocking',
    async (lastSeq) => {
      const runtime = service({
        read: vi.fn(async () => ({
          sessionId: lastSeq === null ? null : 'runtime-session-1',
          whiteboard:
            lastSeq === null
              ? null
              : {
                  id: 'runtime-board-1',
                  viewportSize: 1000,
                  viewportRatio: 0.5625,
                  elements: [],
                },
          lastSeq,
        })),
      });
      const send = vi.fn(async () => {});
      const observation = createNativeWhiteboardObservation();
      const read = buildNativeWhiteboardTools({
        agent: teacher,
        messageId: 'message-1',
        send,
        service: runtime,
        stageId: 'stage-1',
        requestStartWhiteboardOpen: false,
        requestStartManualVisibilityRevision: 3,
        observation,
      }).find((tool) => tool.name === 'wb_read')!;
      const result = await read.execute('read-1', {});
      expect(send).not.toHaveBeenCalled();

      // The read reaches the model with its next request, not the calls already planned.
      expect(observation.lastSeq()).toBeUndefined();
      observation.startRequest(undefined);
      expect(observation.lastSeq()).toBe(lastSeq);
      expect(result).toMatchObject({
        details: {
          durable: { lastSeq },
          presentation: {
            source: 'request_start_snapshot',
            visibility: 'closed',
            drawingAllowedWhenVisibilityClosed: true,
          },
        },
      });
      expect(result.details).not.toHaveProperty('nextMutation');
    },
  );

  it('keeps the board version out of every model-facing schema and rejects it as an argument', () => {
    const tools = build(service()).tools;
    expect(JSON.stringify(tools.map((tool) => tool.parameters))).not.toContain('expectedLastSeq');
    expect(JSON.stringify(tools.map((tool) => tool.description))).not.toMatch(
      /expectedLastSeq|nextMutation/u,
    );

    const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;
    const valid = { content: 'Runtime authority', x: 10, y: 20 };
    expect(draw.prepareArguments?.(valid)).toBe(valid);
    for (const extra of [{ expectedLastSeq: 0 }, { expectedLastSeq: null }, { elementId: 'x' }]) {
      expect(() => draw.prepareArguments?.({ ...valid, ...extra })).toThrow(
        'Native whiteboard arguments must match the strict schema.',
      );
    }
  });

  it('keeps host-owned identity across every additive schema', () => {
    const tools = build(service()).tools;
    const samples: Record<string, Record<string, unknown>> = {
      wb_draw_shape: {
        path: 'M0 0 H1 V1 H0 Z',
        viewBox: [1, 1],
        x: 1,
        y: 2,
        width: 30,
        height: 40,
      },
      wb_draw_chart: {
        chartType: 'bar',
        x: 1,
        y: 2,
        width: 300,
        height: 200,
        data: { labels: ['A'], legends: ['Value'], series: [[1]] },
      },
      wb_draw_latex: { latex: 'x^2', x: 1, y: 2 },
      wb_draw_table: { x: 1, y: 2, width: 300, height: 120, data: [['A']] },
      wb_draw_line: { startX: 1, startY: 2, endX: 30, endY: 40 },
      wb_draw_code: { language: 'python', code: 'print(1)', x: 1, y: 2 },
    };

    for (const [name, sample] of Object.entries(samples)) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      expect(() => tool.prepareArguments?.({ ...sample, elementId: 'model-owned' })).toThrow(
        'strict schema',
      );
      expect(tool.prepareArguments?.(sample)).toBe(sample);
    }
  });

  it('commits element_added, returns canonical post-state, and emits only a projection hint', async () => {
    const runtime = service();
    const { tools, send } = build(runtime);
    const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;
    const params = {
      content: '<unsafe> original ',
      x: 40,
      y: 50,
      width: 300,
      height: 80,
      fontSize: 20,
      color: '#123456',
    };

    expect(draw.prepareArguments?.(params)).toBe(params);
    expect(() => draw.prepareArguments?.({ ...params, newPage: true })).toThrow('strict schema');
    const result = await draw.execute('draw-1', params);

    expect(runtime.append).toHaveBeenCalledWith({
      stageId: 'stage-1',
      expectedLastSeq: null,
      payload: {
        payloadVersion: 1,
        operationId: expect.any(String),
        operation: {
          kind: 'element_added',
          element: expect.objectContaining({
            id: expect.any(String),
            type: 'text',
            left: 40,
            top: 50,
            content: '<p style="font-size: 20px;">&lt;unsafe&gt; original </p>',
          }),
        },
      },
    });
    expect(send).toHaveBeenCalledWith({
      type: 'whiteboard',
      data: { kind: 'projection', stageId: 'stage-1', lastSeq: 0 },
    });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'action' }));
    expect(result).toMatchObject({
      details: {
        operationId: vi.mocked(runtime.append).mock.calls[0]![0].payload.operationId,
        committedSeq: 0,
        lastSeq: 0,
        replayed: false,
        dispatchedAction: true,
        affected: { element: { defaultFontName: 'Canonical Font' } },
      },
    });
  });

  it('keeps host-derived operation and element IDs stable for one logical tool call', async () => {
    const runtime = service();
    const draw = build(runtime).tools.find((tool) => tool.name === 'wb_draw_text')!;
    const params = {
      content: 'stable identity',
      x: 10,
      y: 20,
    };

    await draw.execute('same-tool-call', params);
    await draw.execute('same-tool-call', params);

    const append = vi.mocked(runtime.append);
    const firstPayload = append.mock.calls[0]![0].payload;
    const secondPayload = append.mock.calls[1]![0].payload;
    expect(secondPayload.operationId).toBe(firstPayload.operationId);
    expect(secondPayload.operation).toEqual(firstPayload.operation);
    expect(firstPayload.operationId).toMatch(/^native-wb-operation:[0-9a-f]{64}$/u);
    expect(firstPayload.operation).toMatchObject({
      kind: 'element_added',
      element: { id: expect.stringMatching(/^native-wb-element:[0-9a-f]{64}$/u) },
    });
  });

  it('preserves mixed elements across custom shape draws, rejection, reopen and replay', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const indexedDB = new IDBFactory();
      const store = new BrowserRuntimeStore({
        indexedDB,
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const tools = build(runtime).tools;
      const draws = [
        {
          name: 'wb_draw_shape',
          params: {
            path: 'M1 0 A1 1 0 1 1 1 2 A1 1 0 1 1 1 0 Z',
            viewBox: [2, 2],
            x: 40,
            y: 50,
            width: 120,
            height: 120,
            fillColor: '#123456',
          },
        },
        {
          name: 'wb_draw_chart',
          params: {
            chartType: 'bar',
            x: 200,
            y: 50,
            width: 300,
            height: 200,
            data: { labels: ['A'], legends: ['Score'], series: [[3]] },
          },
        },
        {
          name: 'wb_draw_latex',
          params: { latex: 'E = mc^2', x: 40, y: 220, color: '#111111' },
        },
        {
          name: 'wb_draw_table',
          params: {
            x: 300,
            y: 280,
            width: 360,
            height: 160,
            data: [
              ['Name', 'Value'],
              ['A', '3'],
            ],
          },
        },
        {
          name: 'wb_draw_line',
          params: {
            startX: 80,
            startY: 450,
            endX: 260,
            endY: 500,
            points: ['', 'arrow'],
          },
        },
        {
          name: 'wb_draw_code',
          params: {
            language: 'typescript',
            code: 'const answer = 42;\nconsole.log(answer);',
            x: 500,
            y: 40,
          },
        },
      ] as const;

      for (let index = 0; index < draws.length; index += 1) {
        const draw = draws[index]!;
        const tool = tools.find((candidate) => candidate.name === draw.name)!;
        // Each draw builds on the previous own commit without a model-supplied version.
        const params = draw.params;
        expect(tool.prepareArguments?.(params)).toBe(params);
        await expect(tool.execute(`draw-${draw.name}`, params)).resolves.toMatchObject({
          details: {
            committedSeq: index,
            lastSeq: index,
            replayed: false,
            dispatchedAction: true,
            affected: { element: { type: draw.name.slice('wb_draw_'.length) } },
          },
        });
      }

      const state = await runtime.read('stage-1');
      expect(state.whiteboard?.elements).toEqual([
        expect.objectContaining({
          type: 'shape',
          left: 40,
          top: 50,
          width: 120,
          height: 120,
          viewBox: [2, 2],
          path: 'M1 0 A1 1 0 1 1 1 2 A1 1 0 1 1 1 0 Z',
          fill: '#123456',
          fixedRatio: false,
        }),
        expect.objectContaining({
          type: 'chart',
          left: 200,
          top: 50,
          width: 300,
          height: 200,
          chartType: 'bar',
          data: { labels: ['A'], legends: ['Score'], series: [[3]] },
          themeColors: ['#5b9bd5', '#ed7d31', '#a5a5a5', '#ffc000', '#4472c4'],
        }),
        expect.objectContaining({
          type: 'latex',
          left: 40,
          top: 220,
          width: 400,
          height: 80,
          latex: 'E = mc^2',
          html: expect.stringContaining('katex'),
          color: '#111111',
          fixedRatio: true,
        }),
        expect.objectContaining({
          type: 'table',
          left: 300,
          top: 280,
          width: 360,
          height: 160,
          colWidths: [0.5, 0.5],
          cellMinHeight: 36,
          outline: { width: 2, style: 'solid', color: '#eeece1' },
          data: [
            [
              expect.objectContaining({ colspan: 1, rowspan: 1, text: 'Name' }),
              expect.objectContaining({ colspan: 1, rowspan: 1, text: 'Value' }),
            ],
            [
              expect.objectContaining({ colspan: 1, rowspan: 1, text: 'A' }),
              expect.objectContaining({ colspan: 1, rowspan: 1, text: '3' }),
            ],
          ],
        }),
        expect.objectContaining({
          type: 'line',
          left: 80,
          top: 450,
          width: 2,
          start: [0, 0],
          end: [180, 50],
          style: 'solid',
          color: '#333333',
          points: ['', 'arrow'],
        }),
        expect.objectContaining({
          type: 'code',
          language: 'typescript',
          left: 500,
          top: 40,
          width: 500,
          height: 300,
          showLineNumbers: true,
          fontSize: 14,
          lines: [
            expect.objectContaining({ content: 'const answer = 42;' }),
            expect.objectContaining({ content: 'console.log(answer);' }),
          ],
        }),
      ]);
      const table = state.whiteboard?.elements.find((element) => element.type === 'table');
      const code = state.whiteboard?.elements.find((element) => element.type === 'code');
      expect(table?.data.flat().map((cell) => cell.id)).toEqual([
        expect.stringMatching(/^native-wb-table-cell:[0-9a-f]{64}:0:0$/u),
        expect.stringMatching(/^native-wb-table-cell:[0-9a-f]{64}:0:1$/u),
        expect.stringMatching(/^native-wb-table-cell:[0-9a-f]{64}:1:0$/u),
        expect.stringMatching(/^native-wb-table-cell:[0-9a-f]{64}:1:1$/u),
      ]);
      expect(code?.lines.map((line) => line.id)).toEqual([
        expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:0$/u),
        expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:1$/u),
      ]);

      const shape = tools.find((tool) => tool.name === 'wb_draw_shape')!;
      const custom = {
        path: 'M0 0 L4 0 L0 3 Z',
        viewBox: [4, 3],
        x: 50,
        y: 80,
        width: 120,
        height: 90,
        rotate: 12.5,
        fillColor: '#5b9bd5',
      };
      await expect(shape.execute('mixed-custom', custom)).resolves.toMatchObject({
        details: { committedSeq: 6, replayed: false },
      });
      await expect(
        tools
          .find((tool) => tool.name === 'wb_draw_text')!
          .execute('mixed-label', {
            content: 'Preserve the formula, line, chart, table and code.',
            x: 50,
            y: 190,
          }),
      ).resolves.toMatchObject({ details: { committedSeq: 7 } });
      await expect(
        shape.execute('mixed-curve', {
          ...custom,
          path: 'M0 1 C1 0 2 0 3 1',
          viewBox: [3, 1],
          fillColor: 'transparent',
          stroke: { color: '#333333', width: 2, style: 'dashed' },
        }),
      ).resolves.toMatchObject({ details: { committedSeq: 8 } });

      const mixed = await runtime.read('stage-1');
      expect(mixed.whiteboard?.elements.slice(0, draws.length)).toEqual(state.whiteboard?.elements);
      expect(mixed.whiteboard?.elements.map((element) => element.type)).toEqual([
        'shape',
        'chart',
        'latex',
        'table',
        'line',
        'code',
        'shape',
        'text',
        'shape',
      ]);
      await expect(
        shape.execute('mixed-invalid', { ...custom, path: 'M0 0 Z1 1' }),
      ).resolves.toMatchObject({ isError: true, details: { code: 'INVALID_WHITEBOARD_SHAPE' } });
      await expect(shape.execute('mixed-custom', custom)).resolves.toMatchObject({
        details: { committedSeq: 6, lastSeq: 8, replayed: true },
      });
      await expect(runtime.read('stage-1')).resolves.toEqual(mixed);

      const reopened = createWhiteboardRuntimeService({
        store: new BrowserRuntimeStore({
          indexedDB,
          payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
        }),
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      await expect(reopened.read('stage-1')).resolves.toEqual(mixed);
      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(9);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects non-rectangular tables and model-supplied Native element identity', () => {
    const runtime = service();
    const table = build(runtime).tools.find((tool) => tool.name === 'wb_draw_table')!;
    expect(() =>
      table.prepareArguments?.({
        x: 1,
        y: 2,
        width: 300,
        height: 120,
        data: [['A', 'B'], ['C']],
      }),
    ).toThrow('strict schema');
    expect(() =>
      table.prepareArguments?.({
        x: 1,
        y: 2,
        width: 300,
        height: 120,
        data: [['A']],
        elementId: 'model-owned-id',
      }),
    ).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it('publishes a JSON Schema 2020-12 compatible fixed-length line marker array', () => {
    const runtime = service();
    const line = build(runtime).tools.find((tool) => tool.name === 'wb_draw_line')!;
    const points = (
      line.parameters as {
        properties?: {
          points?: { items?: unknown; minItems?: number; maxItems?: number };
        };
      }
    ).properties?.points;

    expect(points).toMatchObject({ minItems: 2, maxItems: 2 });
    expect(Array.isArray(points?.items)).toBe(false);
    expect(() =>
      line.prepareArguments?.({
        startX: 0,
        startY: 0,
        endX: 100,
        endY: 100,
        points: ['arrow'],
      }),
    ).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it('rejects zero-length lines before append', () => {
    const runtime = service();
    const harness = build(runtime);
    const line = harness.tools.find((tool) => tool.name === 'wb_draw_line')!;

    expect(() =>
      line.prepareArguments?.({
        startX: 12,
        startY: 34,
        endX: 12,
        endY: 34,
      }),
    ).toThrow(
      new Error(
        'wb_draw_line requires distinct start and end points. Change an endpoint or skip this line.',
      ),
    );
    expect(runtime.append).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it.each(['', '\n', '   \t'])('rejects blank code %j before append', (code) => {
    const runtime = service();
    const harness = build(runtime);
    const drawCode = harness.tools.find((tool) => tool.name === 'wb_draw_code')!;

    expect(() =>
      drawCode.prepareArguments?.({
        language: 'python',
        code,
        x: 1,
        y: 2,
      }),
    ).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('rejects empty chart series, palettes, and radar labels before append', () => {
    const runtime = service();
    const chart = build(runtime).tools.find((tool) => tool.name === 'wb_draw_chart')!;
    const base = {
      chartType: 'bar',
      x: 1,
      y: 2,
      width: 300,
      height: 200,
      data: { labels: ['A'], legends: ['Value'], series: [[1]] },
    };

    expect(() => chart.prepareArguments?.({ ...base, data: { ...base.data, series: [] } })).toThrow(
      'strict schema',
    );
    expect(() =>
      chart.prepareArguments?.({ ...base, data: { ...base.data, series: [[]] } }),
    ).toThrow('strict schema');
    expect(() => chart.prepareArguments?.({ ...base, themeColors: [] })).toThrow('strict schema');
    expect(() =>
      chart.prepareArguments?.({
        ...base,
        chartType: 'radar',
        data: { ...base.data, labels: [] },
      }),
    ).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it('rejects incomplete or extra scatter series before append and preserves zero coordinates', async () => {
    const runtime = service();
    const chart = build(runtime).tools.find((tool) => tool.name === 'wb_draw_chart')!;
    const scatter = (series: number[][]) => ({
      chartType: 'scatter',
      x: 1,
      y: 2,
      width: 300,
      height: 200,
      data: { labels: ['A', 'B', 'C'], legends: ['X', 'Y'], series },
    });

    expect(() => chart.prepareArguments?.(scatter([[1, 2, 3]]))).toThrow('exactly two series');
    expect(() => chart.prepareArguments?.(scatter([[1], [2], [3]]))).toThrow('exactly two series');
    expect(() =>
      chart.prepareArguments?.(
        scatter([
          [1, 2, 3],
          [4, 5],
        ]),
      ),
    ).toThrow('missing Y at point 3');
    expect(() => chart.prepareArguments?.(scatter([[1], [4, 5]]))).toThrow('missing X at point 2');
    expect(runtime.append).not.toHaveBeenCalled();

    const params = scatter([
      [0, 2, 3],
      [4, 0, 6],
    ]);
    expect(chart.prepareArguments?.(params)).toEqual(params);
    await expect(chart.execute('scatter', params)).resolves.toMatchObject({
      details: { affected: { element: { chartType: 'scatter', data: params.data } } },
    });
  });

  it('describes bar and column orientation and scatter coordinates in the chart schema', () => {
    const runtime = service();
    const chart = build(runtime).tools.find((tool) => tool.name === 'wb_draw_chart')!;

    const schema = JSON.stringify(chart.parameters);
    expect(schema).toContain(
      'Use bar for vertical bars with category labels on the x-axis. Use column for horizontal bars with category labels on the y-axis.',
    );
    expect(schema).toContain(
      'For scatter, provide exactly two equal-length arrays (series[0] for X, series[1] for Y).',
    );
  });

  it.each([
    [4, 2, 180],
    [11, 0, 396],
    [11, 1, 397],
    [11, 2, 398],
    [11, 4, 400],
    [11, 6, 424],
  ])(
    'estimates the minimum table height for %i rows and %ipx borders',
    async (rows, border, expected) => {
      const table = build(service()).tools.find((tool) => tool.name === 'wb_draw_table')!;
      const result = await table.execute('table-height', {
        x: 100,
        y: 160,
        width: 720,
        height: 180,
        outline: { width: border, style: 'solid', color: '#000000' },
        data: Array.from({ length: rows }, () => ['A', 'B']),
      });
      expect(result.details).toMatchObject({
        affected: { element: { height: 180 }, estimatedContent: { height: expected } },
      });
    },
  );

  it('reports intersecting text bounds without moving the table or flagging touching edges', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const { tools } = build(runtime);
      const text = tools.find((tool) => tool.name === 'wb_draw_text')!;
      const table = tools.find((tool) => tool.name === 'wb_draw_table')!;
      await text.execute('old', { x: 110, y: 380, width: 380, height: 40, content: 'Old note' });
      await text.execute('edge', { x: 820, y: 380, width: 100, height: 40, content: 'Adjacent' });
      const params = {
        x: 100,
        y: 160,
        width: 720,
        height: 180,
        data: Array.from({ length: 11 }, () => ['A', 'B']),
      };
      const result = await table.execute('long', params);
      const elements = (await runtime.read('stage-1')).whiteboard!.elements;
      expect(elements).toHaveLength(3);
      const saved = elements[2]!;
      expect(saved).toMatchObject({ type: 'table', left: 100, top: 160, height: 180 });
      expect(summarizeDirectorElement(saved).height).toBe(180);
      expect(summarizeChildElement(saved).height).toBe(180);
      expect(result.details).toMatchObject({
        affected: {
          element: saved,
          estimatedContent: { height: 398 },
          intersectingTextIds: [elements[0]!.id],
        },
      });
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringContaining('intersectingTextIds') },
      ]);
      await expect(table.execute('long', params)).resolves.toMatchObject({
        details: { replayed: true, committedSeq: 2 },
      });
      const clear = await table.execute('separate', { ...params, x: 490, width: 320 });
      expect(clear.details).toMatchObject({ affected: { element: { left: 490 } } });
      expect(clear.details).not.toHaveProperty('affected.intersectingTextIds');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('warns about rendered overflow after reopening a fixed text frame (#2622)', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const indexedDB = new IDBFactory();
      const open = () =>
        createWhiteboardRuntimeService({
          store: new BrowserRuntimeStore({
            indexedDB,
            payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
          }),
          resolveLearnerKey: () => 'learner-1',
          withMaintenanceLock: (work) => work(),
        });
      const stageId = 'stage-1';
      const example = {
        id: 'example',
        type: 'text' as const,
        left: 8,
        top: 8,
        width: 200,
        height: 100,
        rotate: 0,
        defaultFontName: 'Microsoft YaHei',
        defaultColor: '#333333',
        content:
          '<p style="font-size: 18px;">The slope of a line represents the rate of change of the dependent variable relative to the independent variable.</p>',
      };
      await open().append({
        stageId,
        expectedLastSeq: null,
        payload: {
          payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
          operationId: 'save-example',
          operation: { kind: 'element_added', element: example },
        },
      });

      const runtime = open();
      const { tools, observation } = build(runtime);
      const table = tools.find((tool) => tool.name === 'wb_draw_table')!;
      // Use the reported browser measurement so this test is independent of installed fonts.
      const header = JSON.stringify({ renderer: '0.1.14', boxes: [[0, 8, 8, 200, 209]] });
      const tail = createChildTailStateTransform({
        stageId,
        service: runtime,
        observation,
        agentId: teacher.id,
        messageId: 'message-1',
        preview: async (state) => ({
          image: { type: 'image', data: '', mimeType: 'image/png' },
          bytes: 0,
          notes: [],
          textBounds: readTextMeasurements(header, state!.whiteboard!.elements),
        }),
      });
      await tail([]);
      const draw = async (id: string, y: number, ids: string[]) => {
        const { details } = await table.execute(id, {
          x: 8,
          y,
          width: 200,
          height: 100,
          data: [['A']],
        });
        expect(details).toMatchObject({ affected: { element: { top: y } } });
        if (ids.length) expect(details).toHaveProperty('affected.intersectingTextIds', ids);
        else expect(details).not.toHaveProperty('affected.intersectingTextIds');
      };
      await draw('stored', 90, ['example']);
      await draw('overflow', 124, ['example']);
      await draw('touching', 217, []);
      await draw('below', 230, []);
      const saved = await open().read(stageId);
      expect(saved.whiteboard!.elements[0]).toEqual(example);
      observation.startRequest(saved.lastSeq);
      await draw('no-preview', 124, []);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the measurement on the same text when a sibling deletion shifts indices', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const runtime = createWhiteboardRuntimeService({
        store: new BrowserRuntimeStore({
          indexedDB: new IDBFactory(),
          payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
        }),
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const { tools, observation } = build(runtime);
      const text = tools.find((tool) => tool.name === 'wb_draw_text')!;
      const frame = { x: 8, y: 8, width: 200, height: 100, content: 'Fixed text frame' };
      await text.execute('first', frame);
      await text.execute('measured', frame);
      const state = await runtime.read('stage-1');
      const elements = state.whiteboard!.elements;
      const header = JSON.stringify({ renderer: '0.1.14', boxes: [[1, 8, 8, 200, 209]] });
      observation.startRequest(state.lastSeq, readTextMeasurements(header, elements));
      await tools
        .find((tool) => tool.name === 'wb_delete')!
        .execute('delete-first', { elementId: elements[0]!.id });
      await text.execute('replacement', frame);
      const result = await tools
        .find((tool) => tool.name === 'wb_draw_table')!
        .execute('after-shift', {
          x: 8,
          y: 124,
          width: 200,
          height: 100,
          data: [['A']],
        });
      expect(result.details).toHaveProperty('affected.intersectingTextIds', [elements[1]!.id]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('escapes model-authored table text before committing it', async () => {
    const runtime = service();
    const table = build(runtime).tools.find((tool) => tool.name === 'wb_draw_table')!;
    const params = {
      x: 1,
      y: 2,
      width: 300,
      height: 120,
      data: [['<svg/onload=x>']],
    };

    await table.execute('unsafe-table', params);

    expect(runtime.append).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          operation: expect.objectContaining({
            kind: 'element_added',
            element: expect.objectContaining({
              type: 'table',
              data: [[expect.objectContaining({ text: '&lt;svg/onload=x&gt;' })]],
            }),
          }),
        }),
      }),
    );
  });

  it('exactly replays one logical draw without appending a second record', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const draw = build(runtime).tools.find((tool) => tool.name === 'wb_draw_text')!;
      const params = {
        content: 'one logical draw',
        x: 10,
        y: 20,
      };

      await expect(draw.execute('same-tool-call', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: false, dispatchedAction: true },
      });
      await expect(draw.execute('same-tool-call', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: true, dispatchedAction: true },
      });

      const sessions = await store.listSessions('stage-1', 'learner-1');
      expect(sessions).toHaveLength(1);
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    {
      name: 'wb_draw_table',
      params: { x: 10, y: 20, width: 300, height: 120, data: [['A', 'B']] },
      nestedIds: (element: { data?: Array<Array<{ id: string }>> }) =>
        element.data?.flat().map((cell) => cell.id),
      idPattern: /^native-wb-table-cell:[0-9a-f]{64}:0:[01]$/u,
    },
    {
      name: 'wb_draw_code',
      params: { language: 'python', code: 'x = 1\nprint(x)', x: 10, y: 20 },
      nestedIds: (element: { lines?: Array<{ id: string }> }) =>
        element.lines?.map((line) => line.id),
      idPattern: /^native-wb-code-line:[0-9a-f]{64}:[01]$/u,
    },
  ])('exactly replays $name with stable nested IDs and one record', async (testCase) => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const draw = build(runtime).tools.find((tool) => tool.name === testCase.name)!;
      const params = { ...testCase.params };

      await expect(draw.execute('same-nested-tool-call', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: false, dispatchedAction: true },
      });
      const firstState = await runtime.read('stage-1');
      const firstElement = firstState.whiteboard?.elements[0] as Parameters<
        typeof testCase.nestedIds
      >[0];
      const firstIds = testCase.nestedIds(firstElement);

      await expect(draw.execute('same-nested-tool-call', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: true, dispatchedAction: true },
      });
      const replayedState = await runtime.read('stage-1');
      const replayedElement = replayedState.whiteboard?.elements[0] as Parameters<
        typeof testCase.nestedIds
      >[0];
      expect(testCase.nestedIds(replayedElement)).toEqual(firstIds);
      expect(firstIds).toHaveLength(2);
      firstIds?.forEach((id) => expect(id).toMatch(testCase.idPattern));

      const sessions = await store.listSessions('stage-1', 'learner-1');
      expect(sessions).toHaveLength(1);
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes strict destructive/edit schemas without model-owned authority or identity', () => {
    const runtime = service();
    const tools = build(runtime).tools;
    const deleteTool = tools.find((tool) => tool.name === 'wb_delete')!;
    const clearTool = tools.find((tool) => tool.name === 'wb_clear')!;
    const editTool = tools.find((tool) => tool.name === 'wb_edit_code')!;
    expect(editTool.parameters).toMatchObject({
      type: 'object',
      anyOf: expect.arrayContaining([expect.objectContaining({ type: 'object' })]),
    });
    expect((editTool.parameters as { anyOf?: unknown[] }).anyOf).toHaveLength(4);

    const validDelete = { elementId: 'element-1' };
    const validClear = {};
    expect(deleteTool.prepareArguments?.(validDelete)).toBe(validDelete);
    expect(clearTool.prepareArguments?.(validClear)).toBe(validClear);

    const validEdits = [
      {
        elementId: 'code-1',
        operation: 'insert_after',
        lineId: 'L1',
        content: '\n',
      },
      {
        elementId: 'code-1',
        operation: 'insert_before',
        lineId: 'L1',
        content: 'before',
      },
      {
        elementId: 'code-1',
        operation: 'delete_lines',
        lineIds: ['L1'],
      },
      {
        elementId: 'code-1',
        operation: 'replace_lines',
        lineIds: ['L1'],
        content: 'replacement',
      },
      {
        elementId: 'code-1',
        operation: 'insert_after',
        lineId: '',
        content: 'after legacy empty ID',
      },
      {
        elementId: 'code-1',
        operation: 'delete_lines',
        lineIds: [''],
      },
      {
        elementId: 'code-1',
        operation: 'replace_lines',
        lineIds: [''],
        content: 'replace legacy empty IDs',
      },
    ];
    for (const edit of validEdits) expect(editTool.prepareArguments?.(edit)).toBe(edit);

    for (const invalid of [
      { expectedLastSeq: 0, elementId: 'element-1' },
      { expectedLastSeq: null, elementId: 'element-1' },
      { ...validDelete, boardId: 'model-board' },
      { ...validDelete, element: { id: 'model-element' } },
      { stageId: 'model-stage' },
      {
        elementId: 'code-1',
        operation: 'insert_after',
        lineId: 'L1',
        lineIds: ['L1'],
        content: 'x',
      },
      {
        elementId: 'code-1',
        operation: 'delete_lines',
        lineIds: ['L1', 'L1'],
      },
      {
        elementId: 'code-1',
        operation: 'delete_lines',
        lineIds: ['L1'],
        content: 'irrelevant',
      },
      {
        elementId: 'code-1',
        operation: 'replace_lines',
        lineIds: ['L1'],
        content: '',
      },
      {
        elementId: 'code-1\n',
        operation: 'delete_lines',
        lineIds: ['L1'],
      },
    ]) {
      const tool = Object.hasOwn(invalid, 'operation') ? editTool : deleteTool;
      expect(() => tool.prepareArguments?.(invalid)).toThrow('strict schema');
    }
    expect(() => clearTool.prepareArguments?.({ expectedLastSeq: 0 })).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it.each(['replace_lines', 'delete_lines'])(
    'requires lineIds even for one line in %s',
    (operation) => {
      const edit = build(service()).tools.find((tool) => tool.name === 'wb_edit_code')!;
      const base = {
        elementId: 'code-1',
        operation,
        ...(operation === 'replace_lines' ? { content: 'x = 2' } : {}),
      };
      for (const ids of [
        { lineId: 'L1' },
        { lineId: '' },
        { lineId: 'L1', lineIds: ['L1'] },
        { lineId: 'L1', lineIds: ['L2'] },
        { lineIds: [] },
        {},
      ]) {
        expect(() => edit.prepareArguments!({ ...base, ...ids })).toThrow(
          `${operation} requires lineIds: string[] (non-empty, unique). Omit lineId.`,
        );
      }
      const corrected = { ...base, lineIds: ['L1'] };
      expect(edit.prepareArguments!(corrected)).toBe(corrected);
      expect(() => edit.prepareArguments!({ ...corrected, content: '' })).toThrow(
        operation === 'replace_lines' ? 'Supply non-empty content.' : 'Omit content.',
      );
      expect(() => edit.prepareArguments!({ ...corrected, expectedLastSeq: 1 })).toThrow(
        'no extra fields',
      );
    },
  );

  it.each(['insert_before', 'insert_after'])(
    'explains the single line target for %s',
    (operation) => {
      const edit = build(service()).tools.find((tool) => tool.name === 'wb_edit_code')!;
      const input = { elementId: 'code-1', operation, lineIds: ['L1'], content: 'x' };
      expect(() => edit.prepareArguments!(input)).toThrow(
        `${operation} requires lineId: string and non-empty content. Omit lineIds.`,
      );
    },
  );

  it('lists the supported code edits for a missing or unknown operation', () => {
    const edit = build(service()).tools.find((tool) => tool.name === 'wb_edit_code')!;
    for (const input of [{}, { operation: 'edit' }]) {
      expect(() => edit.prepareArguments!(input)).toThrow(
        'insert_before, insert_after, replace_lines or delete_lines',
      );
    }
  });

  it('edits a readable legacy code block whose persisted line IDs are empty', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      await runtime.append({
        stageId: 'stage-1',
        expectedLastSeq: null,
        payload: {
          payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
          operationId: 'legacy-import:empty-code-line-ids',
          operation: {
            kind: 'legacy_snapshot_imported',
            source: {
              kind: LEGACY_WHITEBOARD_SOURCE_KIND,
              fingerprint: `sha256:${'1'.repeat(64)}`,
            },
            whiteboard: {
              id: 'legacy-board',
              viewportSize: 1000,
              viewportRatio: 0.5625,
              elements: [
                {
                  id: 'legacy-code',
                  type: 'code',
                  language: 'python',
                  lines: [
                    { id: '', content: 'first' },
                    { id: '', content: 'second' },
                  ],
                  fileName: 'legacy.py',
                  showLineNumbers: true,
                  fontSize: 14,
                  left: 10,
                  top: 20,
                  width: 480,
                  height: 240,
                  rotate: 0,
                },
              ],
            },
          },
        },
      });

      const edit = build(runtime, undefined, 0).tools.find((tool) => tool.name === 'wb_edit_code')!;
      await expect(
        edit.execute('edit-after-empty-line-id', {
          elementId: 'legacy-code',
          operation: 'insert_after',
          lineId: '',
          content: 'inserted',
        }),
      ).resolves.toMatchObject({
        details: {
          committedSeq: 1,
          affected: {
            targetLineIds: [''],
            resultLineIds: [expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:0$/u)],
          },
        },
      });
      await expect(runtime.read('stage-1')).resolves.toMatchObject({
        lastSeq: 1,
        whiteboard: {
          elements: [
            {
              id: 'legacy-code',
              lines: [
                { id: '', content: 'first' },
                { id: expect.stringMatching(/^native-wb-code-line:/u), content: 'inserted' },
                { id: '', content: 'second' },
              ],
            },
          ],
        },
      });

      const replaceResult = await edit.execute('edit-replace-empty-line-ids', {
        elementId: 'legacy-code',
        operation: 'replace_lines',
        lineIds: [''],
        content: 'replacement',
      });
      expect(replaceResult).toMatchObject({
        details: {
          committedSeq: 2,
          affected: {
            targetLineIds: [''],
            resultLineIds: [expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:0$/u)],
          },
        },
      });
      const final = await runtime.read('stage-1');
      const finalCode = final.whiteboard?.elements[0];
      expect(finalCode).toMatchObject({
        id: 'legacy-code',
        type: 'code',
        lines: [
          { id: expect.stringMatching(/^native-wb-code-line:/u), content: 'replacement' },
          { id: expect.stringMatching(/^native-wb-code-line:/u), content: 'inserted' },
        ],
      });
      if (finalCode?.type !== 'code') throw new Error('expected code element');
      expect(finalCode.lines.every((line) => line.id.length > 0)).toBe(true);

      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('commits every code-line edit with stable host IDs and supports late exact replay', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const tools = build(runtime).tools;
      const draw = tools.find((tool) => tool.name === 'wb_draw_code')!;
      const edit = tools.find((tool) => tool.name === 'wb_edit_code')!;

      await draw.execute('draw-code-for-edit', {
        language: 'python',
        code: 'x = 1\nprint(x)',
        fileName: 'example.py',
        x: 10,
        y: 20,
        width: 480,
        height: 240,
      });
      const initial = await runtime.read('stage-1');
      const code = initial.whiteboard?.elements[0];
      expect(code?.type).toBe('code');
      if (code?.type !== 'code') throw new Error('expected code element');
      const [firstLine, secondLine] = code.lines;

      const insertResult = await edit.execute('edit-insert', {
        elementId: code.id,
        operation: 'insert_after',
        lineId: firstLine!.id,
        content: 'doubled = x * 2\n',
      });
      expect(insertResult).toMatchObject({
        details: {
          committedSeq: 1,
          affected: {
            elementId: code.id,
            operation: 'insert_after',
            targetLineIds: [firstLine!.id],
            resultLineIds: [
              expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:0$/u),
              expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:1$/u),
            ],
          },
        },
      });
      const afterInsert = await runtime.read('stage-1');
      const inserted = afterInsert.whiteboard?.elements[0];
      if (inserted?.type !== 'code') throw new Error('expected code element');
      const insertedIds = inserted.lines.slice(1, 3).map((line) => line.id);
      expect(inserted.lines.map((line) => line.content)).toEqual([
        'x = 1',
        'doubled = x * 2',
        '',
        'print(x)',
      ]);

      const beforeResult = await edit.execute('edit-insert-before', {
        elementId: code.id,
        operation: 'insert_before',
        lineId: secondLine!.id,
        content: '# display result',
      });
      const beforeLineId = (beforeResult.details as { affected: { resultLineIds: string[] } })
        .affected.resultLineIds[0]!;
      expect(beforeResult).toMatchObject({
        details: {
          committedSeq: 2,
          affected: {
            operation: 'insert_before',
            targetLineIds: [secondLine!.id],
            resultLineIds: [expect.stringMatching(/^native-wb-code-line:[0-9a-f]{64}:0$/u)],
          },
        },
      });

      const replaceParams = {
        elementId: code.id,
        operation: 'replace_lines' as const,
        lineIds: insertedIds,
        content: 'doubled = x * 2',
      };
      await expect(edit.execute('edit-replace', replaceParams)).resolves.toMatchObject({
        details: {
          committedSeq: 3,
          affected: {
            operation: 'replace_lines',
            targetLineIds: insertedIds,
            resultLineIds: [insertedIds[0]],
          },
        },
      });
      await edit.execute('edit-delete', {
        elementId: code.id,
        operation: 'delete_lines',
        lineIds: [secondLine!.id],
      });

      const finalState = await runtime.read('stage-1');
      const finalCode = finalState.whiteboard?.elements[0];
      expect(finalCode).toMatchObject({
        id: code.id,
        type: 'code',
        language: 'python',
        fileName: 'example.py',
        left: 10,
        top: 20,
        width: 480,
        height: 240,
        lines: [
          { id: firstLine!.id, content: 'x = 1' },
          { id: insertedIds[0], content: 'doubled = x * 2' },
          { id: beforeLineId, content: '# display result' },
        ],
      });

      await expect(edit.execute('edit-replace', replaceParams)).resolves.toMatchObject({
        details: {
          committedSeq: 3,
          lastSeq: 4,
          replayed: true,
          affected: {
            operation: 'replace_lines',
            targetLineIds: insertedIds,
            resultLineIds: [insertedIds[0]],
          },
        },
      });
      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('settles delete replay before current-target validation and maps fresh target errors', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const { tools, observation } = build(runtime);
      const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;
      const deleteTool = tools.find((tool) => tool.name === 'wb_delete')!;
      await draw.execute('draw-delete-target', {
        content: 'delete me',
        x: 1,
        y: 2,
      });
      const elementId = (await runtime.read('stage-1')).whiteboard!.elements[0]!.id;
      const params = { elementId };

      await expect(deleteTool.execute('delete-target', params)).resolves.toMatchObject({
        details: {
          committedSeq: 1,
          replayed: false,
          affected: { elementId },
          dispatchedAction: true,
        },
      });
      await expect(deleteTool.execute('delete-target', params)).resolves.toMatchObject({
        details: { committedSeq: 1, replayed: true, affected: { elementId } },
      });
      // A model that last saw the board before the delete gets a conflict, not a target error.
      observation.startRequest(0);
      await expect(deleteTool.execute('delete-stale-missing', params)).resolves.toMatchObject({
        isError: true,
        details: { code: 'STALE_STATE', actualLastSeq: 1 },
      });
      observation.startRequest(1);
      await expect(deleteTool.execute('delete-fresh-missing', params)).resolves.toMatchObject({
        isError: true,
        details: { code: 'WHITEBOARD_ELEMENT_NOT_FOUND', elementId },
      });
      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports an exact draw replay after deletion without restoring the deleted element', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const tools = build(runtime).tools;
      const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;
      const deleteTool = tools.find((tool) => tool.name === 'wb_delete')!;
      const drawParams = {
        content: 'draw once',
        x: 1,
        y: 2,
      };

      const firstDraw = await draw.execute('draw-before-delete', drawParams);
      expect(firstDraw).toMatchObject({
        details: { committedSeq: 0, lastSeq: 0, replayed: false },
      });
      const element = (firstDraw.details as { affected: { element: { id: string; type: string } } })
        .affected.element;
      await deleteTool.execute('delete-drawn-element', {
        elementId: element.id,
      });

      await expect(draw.execute('draw-before-delete', drawParams)).resolves.toMatchObject({
        details: {
          committedSeq: 0,
          lastSeq: 1,
          replayed: true,
          affected: { element: { id: element.id, type: element.type } },
        },
      });
      await expect(runtime.read('stage-1')).resolves.toMatchObject({
        lastSeq: 1,
        whiteboard: { elements: [] },
      });
      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps missing and empty clear as zero-append, zero-projection successful no-ops', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const { tools, send } = build(runtime);
      const clear = tools.find((tool) => tool.name === 'wb_clear')!;
      const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;

      await expect(clear.execute('clear-missing', {})).resolves.toMatchObject({
        details: { noOp: true, lastSeq: null, affected: { cleared: false } },
      });
      expect(send).not.toHaveBeenCalled();

      await draw.execute('draw-before-clear', {
        content: 'temporary',
        x: 1,
        y: 2,
      });
      const clearParams = {};
      await expect(clear.execute('clear-committed', clearParams)).resolves.toMatchObject({
        details: {
          committedSeq: 1,
          replayed: false,
          affected: { cleared: true },
          dispatchedAction: true,
        },
      });
      await expect(clear.execute('clear-committed', clearParams)).resolves.toMatchObject({
        details: { committedSeq: 1, replayed: true, affected: { cleared: true } },
      });
      const beforeNoOpProjectionCount = vi.mocked(send).mock.calls.length;
      const emptyNoOp = await clear.execute('clear-empty', {});
      expect(emptyNoOp).toMatchObject({
        details: { noOp: true, lastSeq: 1, affected: { cleared: false } },
      });
      expect(emptyNoOp.details).not.toHaveProperty('dispatchedAction');
      expect(send).toHaveBeenCalledTimes(beforeNoOpProjectionCount);

      const state = await runtime.read('stage-1');
      expect(state).toMatchObject({ lastSeq: 1, whiteboard: { elements: [] } });
      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps edit target failures without reconciliation or projection', async () => {
    const append = vi.fn(async () => {
      throw new WhiteboardRuntimeCodeLineNotFoundError('code-1', 'missing-line');
    });
    const reconcileOperation = vi.fn();
    const runtime = service({ append, reconcileOperation });
    const { tools, send } = build(runtime);
    const edit = tools.find((tool) => tool.name === 'wb_edit_code')!;

    await expect(
      edit.execute('edit-missing-line', {
        elementId: 'code-1',
        operation: 'delete_lines',
        lineIds: ['missing-line'],
      }),
    ).resolves.toMatchObject({
      isError: true,
      details: {
        code: 'WHITEBOARD_CODE_LINE_NOT_FOUND',
        elementId: 'code-1',
        lineId: 'missing-line',
      },
    });
    expect(append).toHaveBeenCalledOnce();
    expect(reconcileOperation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    {
      error: new WhiteboardRuntimeElementTypeMismatchError('not-code', 'text'),
      expected: {
        code: 'WHITEBOARD_ELEMENT_TYPE_MISMATCH',
        elementId: 'not-code',
        expectedType: 'code',
        actualType: 'text',
      },
    },
    {
      error: new WhiteboardRuntimeCodeLineIdConflictError('code-1', 'duplicate-line'),
      expected: {
        code: 'WHITEBOARD_CODE_LINE_ID_CONFLICT',
        elementId: 'code-1',
        lineId: 'duplicate-line',
      },
    },
  ])('maps $expected.code as a definitive pre-commit edit error', async ({ error, expected }) => {
    const append = vi.fn(async () => {
      throw error;
    });
    const reconcileOperation = vi.fn();
    const runtime = service({ append, reconcileOperation });
    const { tools, send } = build(runtime);
    const edit = tools.find((tool) => tool.name === 'wb_edit_code')!;

    await expect(
      edit.execute('edit-domain-error', {
        elementId: 'code-1',
        operation: 'insert_after',
        lineId: 'L1',
        content: 'new line',
      }),
    ).resolves.toMatchObject({ isError: true, details: expected });
    expect(append).toHaveBeenCalledOnce();
    expect(reconcileOperation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the shared one-append/one-reconcile settlement for destructive mutations', async () => {
    const append = vi.fn(async () => {
      throw new Error('append response lost');
    });
    const reconcileOperation = vi.fn(async () => ({
      status: 'exact' as const,
      committedSeq: 7,
      state: {
        sessionId: 'runtime-session-1',
        lastSeq: 9,
        whiteboard: {
          id: 'runtime-board-1',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          elements: [],
        },
      },
    }));
    const runtime = service({ append, reconcileOperation });
    const { tools, send, observation } = build(runtime, undefined, 6);
    const deleteTool = tools.find((tool) => tool.name === 'wb_delete')!;

    await expect(
      deleteTool.execute('delete-response-lost', {
        elementId: 'deleted-before-response',
      }),
    ).resolves.toMatchObject({
      details: {
        committedSeq: 7,
        lastSeq: 9,
        replayed: true,
        affected: { elementId: 'deleted-before-response' },
        dispatchedAction: true,
      },
    });
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ expectedLastSeq: 6 }));
    expect(reconcileOperation).toHaveBeenCalledOnce();
    // Seqs 8-9 were written by someone else; the model has not seen them.
    expect(observation.lastSeq()).toBe(6);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({
      type: 'whiteboard',
      data: { kind: 'projection', stageId: 'stage-1', lastSeq: 9 },
    });
  });

  it('rejects a write based on an empty board once the board has sequence zero', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const { tools, observation } = build(runtime);
      const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;

      await expect(
        draw.execute('draw-first', {
          content: 'first',
          x: 10,
          y: 20,
        }),
      ).resolves.toMatchObject({ details: { committedSeq: 0 } });
      // The model's latest view is a board state from before that commit.
      observation.startRequest(null);
      await expect(
        draw.execute('draw-stale', {
          content: 'must not commit',
          x: 30,
          y: 40,
        }),
      ).resolves.toMatchObject({
        isError: true,
        details: { code: 'STALE_STATE', expectedLastSeq: null, actualLastSeq: 0 },
      });

      const sessions = await store.listSessions('stage-1', 'learner-1');
      await expect(store.listRecords(sessions[0]!.id)).resolves.toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects whitespace and identity/extra fields before append', () => {
    const runtime = service();
    const draw = build(runtime).tools.find((tool) => tool.name === 'wb_draw_text')!;
    expect(() =>
      draw.prepareArguments?.({
        content: '   ',
        x: 1,
        y: 2,
      }),
    ).toThrow('strict schema');
    expect(() =>
      draw.prepareArguments?.({
        content: 'valid',
        x: 1,
        y: 2,
        stageId: 'attacker-stage',
      }),
    ).toThrow('strict schema');
    expect(() =>
      draw.prepareArguments?.({
        content: 'valid',
        x: Number.POSITIVE_INFINITY,
        y: 2,
      }),
    ).toThrow('strict schema');
    expect(() =>
      draw.prepareArguments?.({
        content: 'valid',
        x: 1,
        y: 2,
        width: 0,
      }),
    ).toThrow('strict schema');
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it('maps CAS conflict to a failed tool result without projection or action observation', async () => {
    const append = vi.fn(async () => {
      throw new RuntimeAppendConflictError('session-1', null, 4);
    });
    const runtime = service({ append });
    const { tools, send } = build(runtime);
    const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;

    const result = await draw.execute('draw-1', {
      content: 'valid',
      x: 1,
      y: 2,
    });

    expect(result).toMatchObject({
      isError: true,
      details: { code: 'STALE_STATE', actualLastSeq: 4 },
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('reconciles an exact committed draw after append settlement becomes uncertain', async () => {
    const append = vi.fn(async () => {
      throw new Error('post-commit fold unavailable');
    });
    const reconcileOperation = vi.fn(async (_stageId, payload) => {
      const operation = payload.operation;
      if (operation.kind !== 'element_added') throw new Error('unexpected operation');
      return {
        status: 'exact' as const,
        committedSeq: 4,
        state: {
          sessionId: 'runtime-session-1',
          lastSeq: 4,
          whiteboard: {
            id: 'runtime-board-1',
            viewportSize: 1000,
            viewportRatio: 0.5625,
            elements: [operation.element],
          },
        },
      };
    });
    const runtime = service({ append, reconcileOperation });
    const { tools, send } = build(runtime);
    const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;

    const result = await draw.execute('draw-uncertain', {
      content: 'already committed',
      x: 1,
      y: 2,
    });

    expect(reconcileOperation).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      details: {
        committedSeq: 4,
        lastSeq: 4,
        replayed: true,
        dispatchedAction: true,
      },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({
      type: 'whiteboard',
      data: { kind: 'projection', stageId: 'stage-1', lastSeq: 4 },
    });
  });

  it('does not retry append or claim failure when an uncertain draw cannot be reconciled', async () => {
    const append = vi.fn(async () => {
      throw new Error('connection reset');
    });
    const reconcileOperation = vi.fn(async () => ({
      status: 'empty' as const,
      state: { sessionId: null, whiteboard: null, lastSeq: null },
    }));
    const runtime = service({ append, reconcileOperation });
    const { tools, send } = build(runtime);
    const draw = tools.find((tool) => tool.name === 'wb_draw_text')!;

    const result = await draw.execute('draw-uncertain', {
      content: 'uncertain result',
      x: 1,
      y: 2,
    });

    expect(append).toHaveBeenCalledOnce();
    expect(reconcileOperation).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      isError: true,
      details: { code: 'WHITEBOARD_MUTATION_UNCERTAIN' },
      content: [
        expect.objectContaining({ text: expect.stringContaining('could not be confirmed') }),
      ],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps learner and Stage partitions disjoint through the Native tool path', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const serviceFor = (learnerKey: string) =>
        createWhiteboardRuntimeService({
          store,
          resolveLearnerKey: () => learnerKey,
          withMaintenanceLock: (work) => work(),
        });
      const learnerA = serviceFor('learner-a');
      const learnerB = serviceFor('learner-b');
      const drawFor = (runtime: WhiteboardRuntimeService, stageId: string, messageId: string) => {
        const observation = createNativeWhiteboardObservation();
        observation.startRequest(null);
        return buildNativeWhiteboardTools({
          agent: teacher,
          messageId,
          send: vi.fn(async () => {}),
          service: runtime,
          stageId,
          requestStartManualVisibilityRevision: 0,
          observation,
        }).find((tool) => tool.name === 'wb_draw_text')!;
      };

      await drawFor(learnerA, 'stage-1', 'message-a1').execute('draw-a1', {
        content: 'learner A, stage 1',
        x: 1,
        y: 1,
      });
      await drawFor(learnerB, 'stage-1', 'message-b1').execute('draw-b1', {
        content: 'learner B, stage 1',
        x: 2,
        y: 2,
      });
      await drawFor(learnerA, 'stage-2', 'message-a2').execute('draw-a2', {
        content: 'learner A, stage 2',
        x: 3,
        y: 3,
      });

      const content = async (runtime: WhiteboardRuntimeService, stageId: string) =>
        (await runtime.read(stageId)).whiteboard?.elements.map((element) =>
          element.type === 'text' ? element.content : '',
        );
      await expect(content(learnerA, 'stage-1')).resolves.toEqual([
        expect.stringContaining('learner A, stage 1'),
      ]);
      await expect(content(learnerB, 'stage-1')).resolves.toEqual([
        expect.stringContaining('learner B, stage 1'),
      ]);
      await expect(content(learnerA, 'stage-2')).resolves.toEqual([
        expect.stringContaining('learner A, stage 2'),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps open and close UI-only while using existing action observation', async () => {
    const runtime = service();
    const { tools, send } = build(runtime);
    const open = tools.find((tool) => tool.name === 'wb_open')!;
    const close = tools.find((tool) => tool.name === 'wb_close')!;

    const openResult = await open.execute('open-1', {});
    expect(openResult).toMatchObject({
      content: [{ text: expect.stringContaining('Do not say the board is open') }],
      details: { actionName: 'wb_open', dispatchedAction: true },
    });
    expect(openResult.content).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringMatching(/did not draw.*continue in the same Child.*wb_draw_\*/u),
      }),
    ]);
    await expect(close.execute('close-1', {})).resolves.toMatchObject({
      content: [{ text: expect.stringContaining('Do not say the board is closed') }],
      details: { actionName: 'wb_close', dispatchedAction: true },
    });
    expect(send).toHaveBeenNthCalledWith(1, {
      type: 'whiteboard',
      data: {
        kind: 'open',
        stageId: 'stage-1',
        manualVisibilityRevision: 3,
      },
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      type: 'whiteboard',
      data: {
        kind: 'close',
        stageId: 'stage-1',
        manualVisibilityRevision: 3,
      },
    });
    expect(runtime.append).not.toHaveBeenCalled();
  });
});

const customTriangle = {
  path: 'M 0 0 L 4 0 L 0 3 Z',
  viewBox: [4, 3],
  x: 100,
  y: 100,
  width: 240,
  height: 180,
};
const invalidShapes = [
  { ...customTriangle, path: undefined },
  { ...customTriangle, viewBox: undefined },
  { ...customTriangle, path: '' },
  { ...customTriangle, path: '   ' },
  { ...customTriangle, path: 'M0 0 Z1 1' },
  { ...customTriangle, path: 'M0 0 L' },
  { ...customTriangle, path: '<svg><path d="M0 0"/></svg>' },
  { ...customTriangle, viewBox: [0, 3] },
  { ...customTriangle, viewBox: [-1, 3] },
  { ...customTriangle, viewBox: [4, Infinity] },
  { ...customTriangle, viewBox: [4] },
  { ...customTriangle, viewBox: [4, 3, 1] },
  { ...customTriangle, path: 'M0 0 L1e999 0' },
  { ...customTriangle, path: 'M0 0 L1000001 0' },
  { ...customTriangle, path: 'M0 0' + ' l100000 0'.repeat(11) },
  { ...customTriangle, path: 'M0 0 L10000 0', viewBox: [0.01, 3] },
  { ...customTriangle, path: 'M0 0' + ' L1 1'.repeat(10001) },
  { ...customTriangle, path: 'M0 0' + ' '.repeat(100001) },
  { ...customTriangle, width: 0 },
  { ...customTriangle, height: -1 },
  { ...customTriangle, width: 1000001 },
  { ...customTriangle, rotate: NaN },
  { ...customTriangle, rotate: Infinity },
  { ...customTriangle, rotate: '30' },
  { ...customTriangle, stroke: { color: '#111', width: -1 } },
  { ...customTriangle, stroke: { color: '#111', width: Infinity } },
  { ...customTriangle, stroke: { color: '#111', width: 2, style: 'unknown' } },
  { ...customTriangle, stroke: { color: '#111', width: 2, extra: true } },
  { ...customTriangle, elementId: 'model-owned' },
  { ...customTriangle, shape: 'rectangle' },
  { ...customTriangle, shape: 'circle' },
  { ...customTriangle, shape: 'triangle' },
  { ...customTriangle, shape: 'custom' },
  { ...customTriangle, shape: 'unknown' },
];

describe('Native whiteboard rotation and custom geometry', () => {
  it('advertises one path-only schema and rejects removed shape discriminators', () => {
    const draw = build(service()).tools.find((tool) => tool.name === 'wb_draw_shape')!;
    expect(draw.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: expect.arrayContaining(['path', 'viewBox']),
    });
    expect(draw.parameters).not.toHaveProperty('anyOf');
    expect(draw.parameters).not.toHaveProperty('properties.shape');
    for (const shape of ['rectangle', 'circle', 'triangle', 'custom']) {
      expect(() => draw.prepareArguments?.({ ...customTriangle, shape })).toThrow(
        'omit the removed shape field',
      );
    }
  });

  it('publishes provider-compatible array items schemas', () => {
    const invalidPaths: string[] = [];
    function visit(value: unknown, path: string) {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'items' && Array.isArray(child)) invalidPaths.push(`${path}.items`);
        if (Array.isArray(child))
          child.forEach((item, index) => visit(item, `${path}.${key}[${index}]`));
        else visit(child, `${path}.${key}`);
      }
    }
    for (const tool of build(service()).tools) visit(tool.parameters, tool.name);
    expect(invalidPaths).toEqual([]);
  });

  it.each([
    { name: 'rectangle', path: 'M0 0 H1 V1 H0 Z', viewBox: [1, 1] },
    {
      name: 'circle',
      path: 'M1 0 A1 1 0 1 1 1 2 A1 1 0 1 1 1 0 Z',
      viewBox: [2, 2],
    },
    { name: 'isosceles triangle', path: 'M1 0 L2 1 L0 1 Z', viewBox: [2, 1] },
  ])('draws a $name using path-only arguments and default styling', async ({ path, viewBox }) => {
    const runtime = service();
    const draw = build(runtime).tools.find((t) => t.name === 'wb_draw_shape')!;
    await draw.execute('basic-shape', {
      path,
      viewBox,
      x: 1,
      y: 2,
      width: 30,
      height: 40,
    });
    expect(runtime.append).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          operation: {
            kind: 'element_added',
            element: expect.objectContaining({
              path,
              viewBox,
              rotate: 0,
              fill: '#5b9bd5',
              fixedRatio: false,
            }),
          },
        }),
      }),
    );
    const op = vi.mocked(runtime.append).mock.calls[0]![0].payload.operation;
    if (op.kind !== 'element_added' || op.element.type !== 'shape')
      throw new Error('missing shape');
    expect(op.element).not.toHaveProperty('outline');
    expect(op.element).not.toHaveProperty('shape');
  });

  it.each([45, -36.86989765, 12.5])(
    'persists rotation %s without changing unrotated coordinates',
    async (rotate) => {
      const runtime = service();
      const draw = build(runtime).tools.find((t) => t.name === 'wb_draw_shape')!;
      const params = {
        path: 'M0 0 H1 V1 H0 Z',
        viewBox: [1, 1],
        x: 520,
        y: 180,
        width: 150,
        height: 150,
        rotate,
      };
      expect(draw.prepareArguments?.(params)).toBe(params);
      await draw.execute('rotate', params);
      expect(runtime.append).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            operation: {
              kind: 'element_added',
              element: expect.objectContaining({
                left: 520,
                top: 180,
                width: 150,
                height: 150,
                rotate,
              }),
            },
          }),
        }),
      );
    },
  );

  it('retains historical preset geometry after path-only draws and storage reopen', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const indexedDB = new IDBFactory();
      const createRuntime = () =>
        createWhiteboardRuntimeService({
          store: new BrowserRuntimeStore({
            indexedDB,
            payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
          }),
          resolveLearnerKey: () => 'learner-1',
          withMaintenanceLock: (work) => work(),
        });
      const historical = [
        'M 0 0 L 1000 0 L 1000 1000 L 0 1000 Z',
        'M 500 0 A 500 500 0 1 1 499 0 Z',
        'M 500 0 L 1000 1000 L 0 1000 Z',
      ].map(
        (path, index): PPTShapeElement => ({
          id: `historical-shape-${index}`,
          type: 'shape',
          path,
          viewBox: [1000, 1000],
          left: index * 100,
          top: 40,
          width: 80,
          height: 80,
          rotate: 0,
          fill: '#5b9bd5',
          fixedRatio: false,
        }),
      );
      const runtime = createRuntime();
      await runtime.append({
        stageId: 'stage-1',
        expectedLastSeq: null,
        payload: {
          payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
          operationId: 'historical-shape-import',
          operation: {
            kind: 'legacy_snapshot_imported',
            source: {
              kind: LEGACY_WHITEBOARD_SOURCE_KIND,
              fingerprint: `sha256:${'1'.repeat(64)}`,
            },
            whiteboard: {
              id: 'historical-board',
              viewportSize: 1000,
              viewportRatio: 0.5625,
              elements: historical,
            },
          },
        },
      });
      const draw = build(runtime, undefined, 0).tools.find(
        (tool) => tool.name === 'wb_draw_shape',
      )!;
      await expect(draw.execute('new-path', customTriangle)).resolves.toMatchObject({
        details: { committedSeq: 1 },
      });
      const reopened = await createRuntime().read('stage-1');
      expect(reopened.whiteboard?.elements.slice(0, 3)).toEqual(historical);
      expect(reopened.whiteboard?.elements).toHaveLength(4);
      expect(reopened.whiteboard?.elements[3]).toMatchObject({ path: customTriangle.path });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { ...customTriangle, rotate: -12.5 },
    {
      ...customTriangle,
      path: 'M0 0 L4 0 L4 2 L2 3 L0 2 Z',
      fillColor: 'transparent',
      stroke: { color: '#111111', width: 2, style: 'dashed' },
    },
    {
      ...customTriangle,
      path: 'M0 1 C1 0 2 0 3 1',
      viewBox: [3, 1],
      fillColor: 'transparent',
      stroke: { color: '#333333', width: 2 },
    },
    {
      ...customTriangle,
      path: 'M1 0 A1 1 0 1 1 1 2 A1 1 0 1 1 1 0 Z',
      viewBox: [2, 2],
    },
    {
      ...customTriangle,
      path: 'M0 0 A1 1 0 0 1 1 1',
      viewBox: [1, 1],
      fillColor: 'transparent',
      stroke: { color: '#000000', width: 2 },
    },
  ])('keeps custom path $path and optional stroke in PPTShapeElement', async (params) => {
    const runtime = service();
    const { tools, send } = build(runtime);
    const draw = tools.find((t) => t.name === 'wb_draw_shape')!;
    expect(draw.prepareArguments?.(params)).toBe(params);
    const result = await draw.execute('geometry', params);
    expect(result).toMatchObject({
      details: {
        committedSeq: 0,
        affected: {
          element: {
            type: 'shape',
            path: params.path,
            viewBox: params.viewBox,
            rotate: 'rotate' in params ? params.rotate : 0,
          },
        },
      },
    });
    if ('stroke' in params)
      expect(result.details).toMatchObject({
        affected: {
          element: {
            outline: {
              ...params.stroke,
              style: 'style' in params.stroke ? params.stroke.style : 'solid',
            },
          },
        },
      });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'whiteboard',
      data: { kind: 'projection', stageId: 'stage-1', lastSeq: 0 },
    });
  });

  it('rejects invalid inputs in preparation and direct execution without records, sessions or events', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const store = new BrowserRuntimeStore({
        indexedDB: new IDBFactory(),
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      const append = vi.fn(runtime.append);
      const { tools, send } = build({ ...runtime, append });
      const draw = tools.find((t) => t.name === 'wb_draw_shape')!;
      for (const params of invalidShapes) {
        expect(() => draw.prepareArguments?.(params)).toThrow(/wb_draw_shape/);
        await expect(draw.execute('invalid', params)).resolves.toMatchObject({
          isError: true,
          details: { code: 'INVALID_WHITEBOARD_SHAPE' },
        });
      }
      expect(append).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      await expect(store.listSessions('stage-1', 'learner-1')).resolves.toEqual([]);
      await expect(runtime.read('stage-1')).resolves.toMatchObject({
        lastSeq: null,
        whiteboard: null,
      });
      const corrected = await draw.execute('corrected', customTriangle);
      expect(corrected).toMatchObject({ details: { committedSeq: 0 } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports a useful grammar error and character position before append', async () => {
    const runtime = service();
    const draw = build(runtime).tools.find((t) => t.name === 'wb_draw_shape')!;
    await expect(
      draw.execute('bad-path', { ...customTriangle, path: 'M0 0 Z1 1' }),
    ).resolves.toMatchObject({
      isError: true,
      details: { error: { code: 'syntax', field: 'path', position: expect.any(Number) } },
      content: [expect.objectContaining({ text: expect.stringContaining('wb_draw_shape path:') })],
    });
    expect(runtime.append).not.toHaveBeenCalled();
  });

  it('retains custom paths and angles after reopening storage, enforces CAS, and exactly replays once', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const indexedDB = new IDBFactory();
    const createRuntime = () => {
      const store = new BrowserRuntimeStore({
        indexedDB,
        payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
      });
      const runtime = createWhiteboardRuntimeService({
        store,
        resolveLearnerKey: () => 'learner-1',
        withMaintenanceLock: (work) => work(),
      });
      return { store, runtime };
    };
    try {
      const { runtime } = createRuntime();
      const params = {
        ...customTriangle,
        rotate: -36.86989765,
        fillColor: 'transparent',
        stroke: { color: '#111', width: 2 },
      };
      const draw = build(runtime).tools.find((t) => t.name === 'wb_draw_shape')!;
      await expect(draw.execute('same-shape', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: false },
      });
      const original = await runtime.read('stage-1');
      const reopened = createRuntime();
      await expect(reopened.runtime.read('stage-1')).resolves.toEqual(original);
      // These tools last saw an empty board: a new write conflicts, an exact replay does not.
      const { tools } = build(reopened.runtime);
      const replay = tools.find((t) => t.name === 'wb_draw_shape')!;
      await expect(replay.execute('stale-shape', params)).resolves.toMatchObject({
        isError: true,
        details: { code: 'STALE_STATE', actualLastSeq: 0 },
      });
      await expect(replay.execute('same-shape', params)).resolves.toMatchObject({
        details: { committedSeq: 0, replayed: true },
      });
      await expect(
        replay.execute('next-shape', {
          path: 'M1 0 L2 1 L0 1 Z',
          viewBox: [2, 1],
          x: 10,
          y: 20,
          width: 30,
          height: 40,
        }),
      ).resolves.toMatchObject({ details: { committedSeq: 1 } });
      await expect(replay.execute('same-shape', params)).resolves.toMatchObject({
        details: { committedSeq: 0, lastSeq: 1, replayed: true },
      });
      const final = await reopened.runtime.read('stage-1');
      expect(final.whiteboard?.elements[0]).toEqual(original.whiteboard?.elements[0]);
      const sessions = await reopened.store.listSessions('stage-1', 'learner-1');
      await expect(reopened.store.listRecords(sessions[0]!.id)).resolves.toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Native whiteboard plain text', () => {
  it.each([
    ['普通中文', '普通中文'],
    ['>', '&gt;'],
    ['&gt;', '&gt;'],
    ['&', '&amp;'],
    ['&#62; &#x3e;', '&gt; &gt;'],
    ['<b>word</b>', '&lt;b&gt;word&lt;/b&gt;'],
    ['&lt;script&gt;alert(1)&lt;/script&gt;', '&lt;script&gt;alert(1)&lt;/script&gt;'],
    ['&unknown;', '&amp;unknown;'],
    ['A&#0;B&#x7f;C&#8;D&#11;E&#12;F&#31;G', 'ABCDEFG'],
    ['A&#9;B&#10;C&#13;D', 'A\tB<br>C<br>D'],
    ['&amp;gt;', '&amp;gt;'],
    ['literal\\ntext', 'literal\\ntext'],
  ])('safely normalizes %s', async (content, expected) => {
    const runtime = service();
    const draw = build(runtime).tools.find((t) => t.name === 'wb_draw_text')!;
    const result = await draw.execute('plain', { content, x: 0, y: 0 });
    expect(result).not.toHaveProperty('isError', true);
    const input = vi.mocked(runtime.append).mock.calls[0]![0];
    expect(input.payload.operation).toMatchObject({
      kind: 'element_added',
      element: { content: `<p style="font-size: 18px;">${expected}</p>` },
    });
  });
});

it('returns only the successful text receipt for a write', async () => {
  const runtime = service();
  const tool = build(runtime).tools.find((t) => t.name === 'wb_draw_text')!;
  const result = await tool.execute('draw', {
    content: 'Label',
    x: 0,
    y: 0,
  });
  expect(runtime.append).toHaveBeenCalledTimes(1);
  expect(result).not.toHaveProperty('isError', true);
  expect(result.details).toMatchObject({ committedSeq: 0, dispatchedAction: true });
  expect(result.details).not.toHaveProperty('nextMutation');
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe('text');
  expect(result.details).not.toHaveProperty('preview');
});

describe('Host-tracked board version', () => {
  function realRuntime() {
    const store = new BrowserRuntimeStore({
      indexedDB: new IDBFactory(),
      payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
    });
    const runtime = createWhiteboardRuntimeService({
      store,
      resolveLearnerKey: () => 'learner-1',
      withMaintenanceLock: (work) => work(),
    });
    const records = async () => {
      const sessions = await store.listSessions('stage-1', 'learner-1');
      return sessions[0] ? store.listRecords(sessions[0].id) : [];
    };
    return { runtime, records };
  }

  /** A Child whose model sees the board only through the request tail, as in the classroom. */
  function child(
    runtime: WhiteboardRuntimeService,
    messageId = 'message-1',
    requestStartWhiteboardOpen?: boolean,
  ) {
    const observation = createNativeWhiteboardObservation();
    const tools = buildNativeWhiteboardTools({
      agent: teacher,
      messageId,
      send: vi.fn(async () => {}),
      service: runtime,
      stageId: 'stage-1',
      requestStartWhiteboardOpen,
      requestStartManualVisibilityRevision: 0,
      observation,
    });
    const tail = createChildTailStateTransform({
      agentId: 'agent',
      messageId: 'message',
      service: runtime,
      stageId: 'stage-1',
      observation,
    });
    return {
      observation,
      tool: (name: string) => tools.find((t) => t.name === name)!,
      /** One model request: the tail is appended before the model writes its tool calls. */
      request: () => tail([]),
    };
  }

  it('shares fresh content across a handoff but samples the panel only on the next chat request', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const { runtime } = realRuntime();
      const first = child(runtime, 'first', false);
      await first.request();
      await first.tool('wb_open').execute('open', {});
      await first.tool('wb_draw_text').execute('draw', { content: 'Refraction', x: 0, y: 0 });
      const second = child(runtime, 'second', false);
      const read = await second.tool('wb_read').execute('handoff', {});
      expect(read.details).toMatchObject({
        durable: { lastSeq: 0, elements: [{ content: expect.stringContaining('Refraction') }] },
        presentation: { visibility: 'closed', source: 'request_start_snapshot' },
      });
      const next = child(runtime, 'next', true);
      expect((await next.tool('wb_read').execute('next-read', {})).details).toMatchObject({
        presentation: { visibility: 'open' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not infer a closed panel when the browser snapshot is missing', async () => {
    const read = await child(service()).tool('wb_read').execute('read', {});
    expect(read.details).toMatchObject({ presentation: { visibility: 'unknown' } });
  });

  it('propagates cancellation during a durable read without sending a browser event', async () => {
    const controller = new AbortController();
    const { tools, send } = build(
      service({
        read: async () => {
          controller.abort();
          return { sessionId: null, whiteboard: null, lastSeq: null };
        },
      }),
    );
    const read = tools.find((tool) => tool.name === 'wb_read')!;
    await expect(read.execute('read', {}, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { board: 'empty', seed: 0 },
    { board: 'non-empty', seed: 2 },
  ])(
    'commits every write a model emits together in one reply on an $board board',
    async ({ seed }) => {
      vi.stubGlobal('IDBKeyRange', IDBKeyRange);
      try {
        const { runtime, records } = realRuntime();
        const setup = child(runtime, 'setup');
        await setup.request();
        for (let index = 0; index < seed; index += 1) {
          await setup.tool('wb_draw_text').execute(`seed-${index}`, {
            content: `Seed ${index}`,
            x: 0,
            y: index * 40,
          });
        }

        const teacherChild = child(runtime);
        await teacherChild.request();
        // Three sibling calls from one model reply. None of them can know the sequence its
        // earlier siblings produce; each one applies on top of the previous own commit.
        const results = [];
        for (const [index, label] of ['A', 'B', 'C'].entries()) {
          results.push(
            await teacherChild
              .tool('wb_draw_text')
              .execute(`sibling-${label}`, { content: label, x: 100, y: index * 60 }),
          );
        }

        expect(results.map((result) => result.details)).toMatchObject([
          { committedSeq: seed, replayed: false },
          { committedSeq: seed + 1, replayed: false },
          { committedSeq: seed + 2, replayed: false },
        ]);
        expect(results.some((result) => 'isError' in result)).toBe(false);
        expect(teacherChild.observation.lastSeq()).toBe(seed + 2);
        await expect(records()).resolves.toHaveLength(seed + 3);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('rejects a write after another writer changed the board, then succeeds on the refreshed state', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const { runtime, records } = realRuntime();
      const teacherChild = child(runtime);
      const other = child(runtime, 'other-writer');
      await teacherChild.request();
      await expect(
        teacherChild.tool('wb_draw_text').execute('a', { content: 'A', x: 0, y: 0 }),
      ).resolves.toMatchObject({ details: { committedSeq: 0 } });

      // Someone else writes after this Child last saw the board.
      await other.request();
      await other.tool('wb_draw_text').execute('external', { content: 'External', x: 0, y: 80 });

      const stale = await teacherChild
        .tool('wb_draw_text')
        .execute('b', { content: 'B', x: 0, y: 160 });
      expect(stale).toMatchObject({
        isError: true,
        details: { code: 'STALE_STATE', expectedLastSeq: 0, actualLastSeq: 1 },
      });
      expect(stale.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('nothing was written') }),
      ]);
      // A sibling planned on the same view is rejected too; the other writer is never overwritten.
      await expect(
        teacherChild.tool('wb_delete').execute('delete-external', {
          elementId: (await runtime.read('stage-1')).whiteboard!.elements[1]!.id,
        }),
      ).resolves.toMatchObject({ isError: true, details: { code: 'STALE_STATE' } });
      await expect(records()).resolves.toHaveLength(2);

      // The next model request shows the current board; no wb_read round trip is needed.
      await teacherChild.request();
      await expect(
        teacherChild.tool('wb_draw_text').execute('b-retry', { content: 'B', x: 0, y: 160 }),
      ).resolves.toMatchObject({ details: { committedSeq: 2 } });
      expect((await runtime.read('stage-1')).whiteboard?.elements).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not advance past writes it has not seen when a late replay settles', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const { runtime } = realRuntime();
      const teacherChild = child(runtime);
      const other = child(runtime, 'other-writer');
      await teacherChild.request();
      const args = { content: 'A', x: 0, y: 0 };
      await teacherChild.tool('wb_draw_text').execute('a', args);
      await other.request();
      await other.tool('wb_draw_text').execute('external', { content: 'External', x: 0, y: 80 });

      await expect(teacherChild.tool('wb_draw_text').execute('a', args)).resolves.toMatchObject({
        details: { committedSeq: 0, lastSeq: 1, replayed: true },
      });
      expect(teacherChild.observation.lastSeq()).toBe(0);
      await expect(
        teacherChild.tool('wb_draw_text').execute('b', { content: 'B', x: 0, y: 160 }),
      ).resolves.toMatchObject({ isError: true, details: { code: 'STALE_STATE' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps calls planned before a wb_read result on the old view, so they cannot overwrite unseen writes', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    try {
      const { runtime } = realRuntime();
      const teacherChild = child(runtime);
      const other = child(runtime, 'other-writer');
      await teacherChild.request();
      await teacherChild.tool('wb_draw_text').execute('a', { content: 'A', x: 0, y: 0 });

      // One reply: [wb_read, wb_clear]. Another writer adds content before the read runs.
      await other.request();
      await other.tool('wb_draw_text').execute('external', { content: 'External', x: 0, y: 80 });
      const read = await teacherChild.tool('wb_read').execute('read', {});
      expect(read.details).toMatchObject({ durable: { lastSeq: 1 } });
      await expect(teacherChild.tool('wb_clear').execute('clear', {})).resolves.toMatchObject({
        isError: true,
        details: { code: 'STALE_STATE', expectedLastSeq: 0, actualLastSeq: 1 },
      });
      expect((await runtime.read('stage-1')).whiteboard?.elements).toHaveLength(2);

      // The next request shows the read result; only now may a clear apply to it.
      await teacherChild.request();
      await expect(teacherChild.tool('wb_clear').execute('clear-2', {})).resolves.toMatchObject({
        details: { committedSeq: 2, affected: { cleared: true } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('applies a wb_read result when the next tail read fails, keeps own commits, and refuses an unseen board', async () => {
    let failRead = false;
    const read = vi.fn(async () => {
      if (failRead) throw new Error('read unavailable');
      return {
        sessionId: 'runtime-session-1',
        lastSeq: 3,
        whiteboard: { id: 'board', viewportSize: 1000, viewportRatio: 0.5625, elements: [] },
      };
    });
    const runtime = service({ read });
    const observation = createNativeWhiteboardObservation();
    const send = vi.fn(async () => {});
    const tools = buildNativeWhiteboardTools({
      agent: teacher,
      messageId: 'message-1',
      send,
      service: runtime,
      stageId: 'stage-1',
      requestStartWhiteboardOpen: true,
      requestStartManualVisibilityRevision: 0,
      observation,
    });
    const draw = tools.find((t) => t.name === 'wb_draw_text')!;
    const tail = createChildTailStateTransform({
      agentId: 'agent',
      messageId: 'message',
      service: runtime,
      stageId: 'stage-1',
      observation,
    });

    // The first tail read failed: nothing has been seen, so nothing is written.
    failRead = true;
    await tail([]);
    failRead = false;
    await expect(draw.execute('unseen', { content: 'A', x: 0, y: 0 })).resolves.toMatchObject({
      isError: true,
      details: { code: 'WHITEBOARD_NOT_OBSERVED' },
    });
    await tools.find((t) => t.name === 'wb_read')!.execute('read', {});
    await expect(draw.execute('same-reply', { content: 'A', x: 0, y: 0 })).resolves.toMatchObject({
      details: { code: 'WHITEBOARD_NOT_OBSERVED' },
    });
    expect(runtime.append).not.toHaveBeenCalled();

    // The next tail read fails too; the model now sees the wb_read result, so it applies.
    failRead = true;
    await tail([]);
    expect(observation.lastSeq()).toBe(3);
    await draw.execute('seen', { content: 'A', x: 0, y: 0 });
    expect(runtime.append).toHaveBeenCalledWith(expect.objectContaining({ expectedLastSeq: 3 }));

    // An own commit reported after an earlier read wins when the following tail read fails.
    observation.startRequest(3);
    observation.report(3);
    observation.commit(4);
    observation.startRequest(undefined);
    expect(observation.lastSeq()).toBe(4);
  });

  it('allows existing object and code-line IDs from fresh tail observations', () => {
    const tools = build(service()).tools;
    for (const name of ['wb_delete', 'wb_edit_code']) {
      expect(tools.find((t) => t.name === name)!.description).toContain(
        'latest wb_read or fresh whiteboard tail state',
      );
    }
  });
});
