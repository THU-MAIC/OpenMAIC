import type {
  CodeLine,
  PPTChartElement,
  PPTCodeElement,
  PPTElement,
  PPTLatexElement,
  PPTLineElement,
  PPTShapeElement,
  PPTTableElement,
  PPTTextElement,
} from '@openmaic/dsl';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { RuntimeAppendConflictError } from '@openmaic/storage';
import { Type, type Static, type TObject, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { createHash } from 'node:crypto';
import katex from 'katex';
import { safeKatexOptions } from '@openmaic/dsl';
import { getElementRange, INPUT_PATH_LIMITS, validateShapeGeometry } from '@openmaic/geometry';

import { getAgentToolAttemptKey } from '@/lib/agent/runtime/tool-observer';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import {
  WhiteboardRuntimeSessionAmbiguousError,
  WhiteboardRuntimeSessionInvariantError,
  type WhiteboardRuntimeService,
} from '@/lib/whiteboard/runtime/store';
import {
  WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
  WhiteboardRuntimeCodeLineIdConflictError,
  WhiteboardRuntimeCodeLineNotFoundError,
  WhiteboardRuntimeElementNotFoundError,
  WhiteboardRuntimeElementTypeMismatchError,
  WhiteboardRuntimeNoChangeError,
  type FoldedWhiteboardRuntimeState,
  type WhiteboardCodeLinesEdit,
  type WhiteboardRuntimeOperationV1,
  type WhiteboardRuntimePayloadV1,
} from '@/lib/whiteboard/runtime/types';
import { decodeHtmlEntities } from '@/lib/export/pptx-rich-text';
import type { TextMeasurements } from '../whiteboard-text-bounds';
import type { NativeWhiteboardObservation } from '../whiteboard-observation';
import { estimateTableContent } from '../whiteboard-table-bounds';
import { requestStartVisibility } from '@/lib/chat/store-state';
import type { SendEvent } from '../types';

const EmptyParams = Type.Object({}, { additionalProperties: false });
const NativeWhiteboardDrawTextParams = Type.Object(
  {
    content: Type.String({
      minLength: 1,
      pattern: '\\S',
      description: 'Plain text, not HTML markup or HTML entities.',
    }),
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    height: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    fontSize: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    color: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const NativeWhiteboardDrawShapeParams = Type.Object(
  {
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number({ exclusiveMinimum: 0 }),
    height: Type.Number({ exclusiveMinimum: 0 }),
    rotate: Type.Optional(
      Type.Number({
        description:
          'Finite angle in degrees around the box center; defaults to 0. Positive is clockwise.',
      }),
    ),
    fillColor: Type.Optional(
      Type.String({ minLength: 1, description: 'Use transparent for unfilled paths.' }),
    ),
    stroke: Type.Optional(
      Type.Object(
        {
          color: Type.String({ minLength: 1 }),
          width: Type.Number({ exclusiveMinimum: 0, maximum: INPUT_PATH_LIMITS.maxCoordinate }),
          style: Type.Optional(
            Type.Union([Type.Literal('solid'), Type.Literal('dashed'), Type.Literal('dotted')]),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    path: Type.String({
      minLength: 1,
      maxLength: INPUT_PATH_LIMITS.maxLength,
      pattern: '\\S',
      description: 'SVG path d data only, beginning with M or m; never a complete SVG document.',
    }),
    // Homogeneous items works with providers that reject the older tuple items array.
    viewBox: Type.Unsafe<[number, number]>({
      type: 'array',
      items: Type.Number({ exclusiveMinimum: 0 }),
      minItems: 2,
      maxItems: 2,
      description:
        'Positive [width, height] in path coordinates. The element width/height scale these coordinates independently.',
    }),
  },
  { additionalProperties: false },
);
const NativeWhiteboardDrawChartParams = Type.Object(
  {
    chartType: Type.Union(
      [
        Type.Literal('bar'),
        Type.Literal('column'),
        Type.Literal('line'),
        Type.Literal('pie'),
        Type.Literal('ring'),
        Type.Literal('area'),
        Type.Literal('radar'),
        Type.Literal('scatter'),
      ],
      {
        description:
          'Use bar for vertical bars with category labels on the x-axis. Use column for horizontal bars with category labels on the y-axis.',
      },
    ),
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number({ exclusiveMinimum: 0 }),
    height: Type.Number({ exclusiveMinimum: 0 }),
    data: Type.Object(
      {
        labels: Type.Array(Type.String()),
        legends: Type.Array(Type.String()),
        series: Type.Array(Type.Array(Type.Number(), { minItems: 1 }), {
          minItems: 1,
          description:
            'For scatter, provide exactly two equal-length arrays (series[0] for X, series[1] for Y). Scatter labels may be empty.',
        }),
      },
      { additionalProperties: false },
    ),
    themeColors: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  },
  { additionalProperties: false },
);
const NativeWhiteboardDrawLatexParams = Type.Object(
  {
    latex: Type.String({ minLength: 1, pattern: '\\S' }),
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    height: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    color: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const NativeWhiteboardDrawTableParams = Type.Object(
  {
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number({ exclusiveMinimum: 0 }),
    height: Type.Number({ exclusiveMinimum: 0 }),
    data: Type.Array(Type.Array(Type.String(), { minItems: 1 }), { minItems: 1 }),
    outline: Type.Optional(
      Type.Object(
        {
          width: Type.Number({ minimum: 0 }),
          style: Type.Union([
            Type.Literal('solid'),
            Type.Literal('dashed'),
            Type.Literal('dotted'),
          ]),
          color: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
    theme: Type.Optional(
      Type.Object({ color: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);
const LineMarker = Type.Union([Type.Literal(''), Type.Literal('arrow')]);
const NativeWhiteboardDrawLineParams = Type.Object(
  {
    startX: Type.Number(),
    startY: Type.Number(),
    endX: Type.Number(),
    endY: Type.Number(),
    color: Type.Optional(Type.String({ minLength: 1 })),
    width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    style: Type.Optional(Type.Union([Type.Literal('solid'), Type.Literal('dashed')])),
    points: Type.Optional(Type.Array(LineMarker, { minItems: 2, maxItems: 2 })),
  },
  { additionalProperties: false },
);
const NativeWhiteboardDrawCodeParams = Type.Object(
  {
    language: Type.String({ minLength: 1, pattern: '\\S' }),
    code: Type.String({ minLength: 1, pattern: '\\S' }),
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    height: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    fileName: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const SafeWhiteboardIdentifier = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern: '^[^\\x00-\\x1f\\x7f\\u2028\\u2029]+$',
});
// CodeLine.id is a plain string in the persisted DSL contract. Keep target IDs compatible with
// every readable legacy line while retaining strict host-owned IDs for newly written lines.
const ExistingWhiteboardCodeLineId = Type.String();
const NativeWhiteboardDeleteParams = Type.Object(
  {
    elementId: SafeWhiteboardIdentifier,
  },
  { additionalProperties: false },
);
const NativeWhiteboardEditCodeParams = Type.Union(
  [
    Type.Object(
      {
        elementId: SafeWhiteboardIdentifier,
        operation: Type.Literal('insert_after'),
        lineId: ExistingWhiteboardCodeLineId,
        content: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        elementId: SafeWhiteboardIdentifier,
        operation: Type.Literal('insert_before'),
        lineId: ExistingWhiteboardCodeLineId,
        content: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        elementId: SafeWhiteboardIdentifier,
        operation: Type.Literal('delete_lines'),
        lineIds: Type.Array(ExistingWhiteboardCodeLineId, { minItems: 1, uniqueItems: true }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        elementId: SafeWhiteboardIdentifier,
        operation: Type.Literal('replace_lines'),
        lineIds: Type.Array(ExistingWhiteboardCodeLineId, { minItems: 1, uniqueItems: true }),
        content: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
  ],
  { type: 'object' },
);

type EmptyParams = Static<typeof EmptyParams>;
type NativeWhiteboardDrawTextParams = Static<typeof NativeWhiteboardDrawTextParams>;
type NativeWhiteboardDrawShapeParams = Static<typeof NativeWhiteboardDrawShapeParams>;
type NativeWhiteboardDrawChartParams = Static<typeof NativeWhiteboardDrawChartParams>;
type NativeWhiteboardDrawLatexParams = Static<typeof NativeWhiteboardDrawLatexParams>;
type NativeWhiteboardDrawTableParams = Static<typeof NativeWhiteboardDrawTableParams>;
type NativeWhiteboardDrawLineParams = Static<typeof NativeWhiteboardDrawLineParams>;
type NativeWhiteboardDrawCodeParams = Static<typeof NativeWhiteboardDrawCodeParams>;
type NativeWhiteboardDeleteParams = Static<typeof NativeWhiteboardDeleteParams>;
type NativeWhiteboardEditCodeParams = Static<typeof NativeWhiteboardEditCodeParams>;

const DRAW_TEXT_KEYS = new Set(['content', 'x', 'y', 'width', 'height', 'fontSize', 'color']);
const DRAW_SHAPE_KEYS = new Set([
  'x',
  'y',
  'width',
  'height',
  'fillColor',
  'rotate',
  'path',
  'viewBox',
  'stroke',
]);
const DRAW_CHART_KEYS = new Set(['chartType', 'x', 'y', 'width', 'height', 'data', 'themeColors']);
const DRAW_LATEX_KEYS = new Set(['latex', 'x', 'y', 'width', 'height', 'color']);
const DRAW_TABLE_KEYS = new Set(['x', 'y', 'width', 'height', 'data', 'outline', 'theme']);
const DRAW_LINE_KEYS = new Set([
  'startX',
  'startY',
  'endX',
  'endY',
  'color',
  'width',
  'style',
  'points',
]);
const DRAW_CODE_KEYS = new Set(['language', 'code', 'x', 'y', 'width', 'height', 'fileName']);
const DELETE_KEYS = new Set(['elementId']);
const EDIT_CODE_KEYS = new Set(['elementId', 'operation', 'lineId', 'lineIds', 'content']);

/** A rehearsal record rejected an edit for its size before writing anything. */
export class RehearsalTooLarge extends Error {
  override readonly name = 'RehearsalTooLarge';

  constructor(
    readonly bytes: number,
    readonly limitBytes: number,
  ) {
    super(`Whiteboard rehearsal record is ${bytes} bytes; the limit is ${limitBytes} bytes`);
  }
}

class WhiteboardShapeInputError extends Error {
  constructor(
    readonly geometryError: { code: string; field: string; message: string; position?: number },
  ) {
    super(`wb_draw_shape ${geometryError.field}: ${geometryError.message} (${geometryError.code})`);
  }
}

function prepareShapeArguments(args: unknown): NativeWhiteboardDrawShapeParams {
  let params: NativeWhiteboardDrawShapeParams;
  try {
    params = strictArguments<NativeWhiteboardDrawShapeParams>(
      NativeWhiteboardDrawShapeParams,
      args,
      DRAW_SHAPE_KEYS,
    );
  } catch {
    if (
      typeof args === 'object' &&
      args !== null &&
      'path' in args &&
      typeof args.path === 'string' &&
      args.path.length > INPUT_PATH_LIMITS.maxLength
    ) {
      throw new WhiteboardShapeInputError({
        code: 'resource_limit',
        field: 'path',
        message: `Path exceeds ${INPUT_PATH_LIMITS.maxLength} code units; shorten the path.`,
      });
    }
    throw new WhiteboardShapeInputError({
      code: 'invalid_arguments',
      field: 'params',
      message:
        'Native whiteboard arguments must match the strict schema. Every shape requires a non-empty SVG path and positive [width, height] viewBox; omit the removed shape field. x/y/rotate must be finite, width/height positive, and stroke requires color and positive width. No extra fields are allowed.',
    });
  }
  const geometry = validateShapeGeometry({
    path: params.path,
    viewBox: params.viewBox,
    width: params.width,
    height: params.height,
  });
  if (!geometry.ok) throw new WhiteboardShapeInputError(geometry.error);
  return params;
}

const DEFAULT_CHART_THEME = ['#5b9bd5', '#ed7d31', '#a5a5a5', '#ffc000', '#4472c4'];

export const NATIVE_WHITEBOARD_ACTION_NAMES = [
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
] as const;
const NATIVE_WHITEBOARD_ACTION_SET = new Set<string>(NATIVE_WHITEBOARD_ACTION_NAMES);
const NATIVE_WHITEBOARD_MUTATION_ACTION_SET = new Set<string>(
  NATIVE_WHITEBOARD_ACTION_NAMES.filter((action) => action !== 'wb_open' && action !== 'wb_close'),
);

export function hasNativeWhiteboardAction(actions: readonly string[]): boolean {
  return actions.some((action) => NATIVE_WHITEBOARD_ACTION_SET.has(action));
}

function hasNativeWhiteboardMutation(actions: readonly string[]): boolean {
  return actions.some((action) => NATIVE_WHITEBOARD_MUTATION_ACTION_SET.has(action));
}

function strictArguments<T>(schema: TSchema, args: unknown, keys: ReadonlySet<string>): T {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('Native whiteboard arguments must match the strict schema.');
  }
  try {
    const prototype = Object.getPrototypeOf(args);
    if (
      (prototype !== Object.prototype && prototype !== null) ||
      !Reflect.ownKeys(args).every((key) => typeof key === 'string' && keys.has(key)) ||
      !Value.Check(schema, args)
    ) {
      throw new Error('invalid');
    }
  } catch {
    throw new Error('Native whiteboard arguments must match the strict schema.');
  }
  return args as T;
}

function prepareCodeEditArguments(args: unknown): NativeWhiteboardEditCodeParams {
  let operation: unknown;
  try {
    if (typeof args === 'object' && args !== null && 'operation' in args)
      operation = args.operation;
    return strictArguments<NativeWhiteboardEditCodeParams>(
      NativeWhiteboardEditCodeParams,
      args,
      EDIT_CODE_KEYS,
    );
  } catch {
    let hint = 'Use operation insert_before, insert_after, replace_lines or delete_lines.';
    if (operation === 'replace_lines' || operation === 'delete_lines') {
      hint =
        `${operation} requires lineIds: string[] (non-empty, unique). Omit lineId. ` +
        (operation === 'replace_lines' ? 'Supply non-empty content.' : 'Omit content.');
    } else if (operation === 'insert_before' || operation === 'insert_after') {
      hint = `${operation} requires lineId: string and non-empty content. Omit lineIds.`;
    }
    throw new Error(
      `wb_edit_code arguments must match the strict schema. ${hint} Use a valid elementId and no extra fields.`,
    );
  }
}

function escapeText(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function paragraphHtml(content: string, fontSize: number): string {
  // Drop C0 controls except tab/newlines, plus DEL, after decoding numeric entities.
  const plain = decodeHtmlEntities(content).replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu,
    '',
  );
  return `<p style="font-size: ${fontSize}px;">${escapeText(plain).replace(/\r\n|\r|\n/gu, '<br>')}</p>`;
}

function logicalInvocationDigest(messageId: string, toolCallId: string): string {
  return createHash('sha256').update(messageId).update('\0').update(toolCallId).digest('hex');
}

/**
 * A rehearsal belongs to one execution, so its IDs follow the tool attempt: a provider that
 * reuses a tool call ID in another run, step or attempt gets a new operation. The shared board
 * keeps the logical ID, whose retry replays the earlier commit.
 */
function invocationDigestFor(opts: NativeWhiteboardToolOptions, toolCallId: string): string {
  const attempt = opts.service.rehearsal ? getAgentToolAttemptKey() : undefined;
  if (!attempt || attempt.toolCallId !== toolCallId) {
    return logicalInvocationDigest(opts.messageId, toolCallId);
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        attempt.runId,
        attempt.stepSeq,
        attempt.attemptSeq,
        opts.messageId,
        toolCallId,
      ]),
    )
    .digest('hex');
}

const REHEARSAL_PENDING =
  'Rehearsed privately for this response. The learner does not see it yet; it appears when playback reaches this call.';
const REHEARSAL_DESCRIPTION =
  'In this response edits are rehearsed privately and reach the learner only when playback reaches the call.';

function tooLargeText(error: RehearsalTooLarge): string {
  const percent = Math.max(1, Math.floor((error.limitBytes / error.bytes) * 100));
  return `This edit is ${error.bytes} bytes when stored and the limit is ${error.limitBytes} bytes, so nothing was written. Stored size includes generated line and cell IDs and rendered formula markup. Split the content across several smaller calls, each below about ${percent}% of this one (for example fewer code lines or table rows per call), then continue.`;
}

function textResult(text: string, details?: unknown, isError = false): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    details: details ?? {},
    ...(isError ? { isError: true } : {}),
  };
}

function failedResult(code: string, text: string, details?: Record<string, unknown>) {
  return textResult(text, { code, ...details }, true);
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException(
        typeof signal?.reason === 'string' ? signal.reason : 'Operation aborted',
        'AbortError',
      );
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted ||
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError'),
  );
}

function intersectingTextIds(
  table: ReturnType<typeof estimateTableContent>,
  elements: PPTElement[],
  measuredTextBounds?: TextMeasurements,
) {
  const ids: string[] = [];
  for (const element of elements) {
    if (element.type !== 'text') continue;
    const { minX, minY, maxX, maxY } =
      measuredTextBounds?.get(element.id) ?? getElementRange(element);
    if (
      minX < table.x + table.width &&
      maxX > table.x &&
      minY < table.y + table.height &&
      maxY > table.y
    ) {
      ids.push(element.id);
    }
  }
  return ids;
}

function durableReadResult(state: Awaited<ReturnType<WhiteboardRuntimeService['read']>>) {
  const whiteboard = state.whiteboard;
  return {
    exists: state.lastSeq !== null,
    lastSeq: state.lastSeq,
    viewportSize: whiteboard?.viewportSize ?? 1000,
    viewportRatio: whiteboard?.viewportRatio ?? 0.5625,
    elements: whiteboard?.elements ?? [],
  };
}

type NativeWhiteboardToolOptions = {
  /** PBL teaching boards can archive the current page with the first stroke of the next. */
  allowPageTurns?: boolean;
  agent: AgentConfig;
  messageId: string;
  send: SendEvent;
  service: WhiteboardRuntimeService;
  stageId: string;
  requestStartWhiteboardOpen?: boolean;
  requestStartManualVisibilityRevision: number;
  /**
   * The board sequence the model's planned calls are based on. Pass the instance that is also told
   * when each model request starts (the Child's request tail).
   */
  observation: NativeWhiteboardObservation;
};

type MutationAffected = Record<string, unknown>;

async function settleWhiteboardMutation(
  opts: NativeWhiteboardToolOptions,
  payload: WhiteboardRuntimePayloadV1,
  affectedFromCommittedState: (
    state: FoldedWhiteboardRuntimeState,
    replayed: boolean,
  ) => MutationAffected | null,
  signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
  const failedMutation = (code: string, text: string, details?: Record<string, unknown>) =>
    failedResult(code, text, { ...details, operationId: payload.operationId });
  const rehearsal = opts.service.rehearsal === true;
  const committedResult = async (
    committedSeq: number,
    state: FoldedWhiteboardRuntimeState,
    replayed: boolean,
  ): Promise<AgentToolResult<unknown>> => {
    if (signal?.aborted) throw abortReason(signal);
    const affected = affectedFromCommittedState(state, replayed);
    if (affected === null || state.lastSeq === null) {
      return failedMutation(
        'WHITEBOARD_RUNTIME_POST_COMMIT_VERIFICATION_FAILED',
        rehearsal
          ? 'Whiteboard rehearsal verification failed; the outcome may be uncertain. Read before any further mutation.'
          : 'Whiteboard commit verification failed; the commit outcome may be uncertain. Read before any further mutation.',
      );
    }
    // A rehearsal has nothing on the shared board to project yet.
    if (!rehearsal) {
      try {
        await opts.send({
          type: 'whiteboard',
          data: { kind: 'projection', stageId: opts.stageId, lastSeq: state.lastSeq },
        });
      } catch {
        // Projection is best-effort and cannot change durable settlement.
      }
    }
    // A sibling call in the same model reply builds on this commit. Advance only when the commit
    // is still the tail: a later write by anyone else must remain unobserved and stay a conflict.
    if (state.lastSeq === committedSeq) opts.observation.commit(committedSeq);
    const result = rehearsal
      ? { rehearsed: true, pending: REHEARSAL_PENDING, lastSeq: state.lastSeq, replayed, affected }
      : {
          committedSeq,
          lastSeq: state.lastSeq,
          replayed,
          affected,
        };
    return textResult(JSON.stringify(result), {
      ...result,
      operationId: payload.operationId,
      dispatchedAction: true,
    });
  };

  const expectedLastSeq = opts.observation.lastSeq();
  if (expectedLastSeq === undefined) {
    return failedResult(
      'WHITEBOARD_NOT_OBSERVED',
      'No whiteboard state has been observed yet, so nothing was written. Call wb_read, then retry.',
    );
  }
  try {
    const appended = await opts.service.append({
      stageId: opts.stageId,
      expectedLastSeq,
      payload,
    });
    return committedResult(appended.committedSeq, appended.state, appended.replayed);
  } catch (error) {
    if (isAbort(error, signal)) throw abortReason(signal);
    if (error instanceof RehearsalTooLarge) {
      return failedMutation('WHITEBOARD_REHEARSAL_TOO_LARGE', tooLargeText(error), {
        bytes: error.bytes,
        limitBytes: error.limitBytes,
      });
    }
    if (error instanceof RuntimeAppendConflictError) {
      return failedMutation(
        'STALE_STATE',
        'The whiteboard changed after the state this call was based on, so nothing was written. Check the current board in the refreshed whiteboard state or with wb_read, then retry only if the change is still needed.',
        { expectedLastSeq, actualLastSeq: error.actualLastSeq },
      );
    }
    if (error instanceof WhiteboardRuntimeSessionAmbiguousError) {
      return failedMutation(
        'WHITEBOARD_RUNTIME_SESSION_AMBIGUOUS',
        'Whiteboard session state is ambiguous; no new mutation was accepted.',
      );
    }
    if (error instanceof WhiteboardRuntimeSessionInvariantError) {
      return failedMutation(
        'WHITEBOARD_RUNTIME_SESSION_INVARIANT',
        'Whiteboard session state violates the runtime invariant.',
      );
    }
    if (error instanceof WhiteboardRuntimeElementNotFoundError) {
      return failedMutation('WHITEBOARD_ELEMENT_NOT_FOUND', error.message, {
        elementId: error.elementId,
      });
    }
    if (error instanceof WhiteboardRuntimeElementTypeMismatchError) {
      return failedMutation('WHITEBOARD_ELEMENT_TYPE_MISMATCH', error.message, {
        elementId: error.elementId,
        expectedType: error.expectedType,
        actualType: error.actualType,
      });
    }
    if (error instanceof WhiteboardRuntimeCodeLineNotFoundError) {
      return failedMutation('WHITEBOARD_CODE_LINE_NOT_FOUND', error.message, {
        elementId: error.elementId,
        lineId: error.lineId,
      });
    }
    if (error instanceof WhiteboardRuntimeCodeLineIdConflictError) {
      return failedMutation('WHITEBOARD_CODE_LINE_ID_CONFLICT', error.message, {
        elementId: error.elementId,
        lineId: error.lineId,
      });
    }
    if (error instanceof WhiteboardRuntimeNoChangeError) {
      const lastSeq = error.state ? error.state.lastSeq : expectedLastSeq;
      const result = {
        noOp: true,
        lastSeq,
        affected: { cleared: false },
      };
      return textResult(JSON.stringify(result), { ...result, operationId: payload.operationId });
    }
    try {
      const reconciled = await opts.service.reconcileOperation(opts.stageId, payload);
      if (signal?.aborted) throw abortReason(signal);
      if (reconciled.status === 'exact') {
        return committedResult(reconciled.committedSeq, reconciled.state, true);
      }
    } catch (reconciliationError) {
      if (isAbort(reconciliationError, signal)) throw abortReason(signal);
    }
    return failedMutation(
      'WHITEBOARD_MUTATION_UNCERTAIN',
      'Whiteboard mutation outcome could not be confirmed. Call wb_read before any further mutation.',
    );
  }
}

function runtimePayload(
  invocationDigest: string,
  operation: WhiteboardRuntimeOperationV1,
): WhiteboardRuntimePayloadV1 {
  return {
    payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
    operationId: `native-wb-operation:${invocationDigest}`,
    operation,
  };
}

function codeLines(
  content: string,
  invocationDigest: string,
  reusableLineIds: readonly string[] = [],
): CodeLine[] {
  return content.split('\n').map((lineContent, index) => {
    const reusableLineId = reusableLineIds[index];
    const canReuse =
      reusableLineId !== undefined &&
      reusableLineId.length > 0 &&
      reusableLineId.length <= 512 &&
      !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(reusableLineId);
    return {
      id: canReuse ? reusableLineId : `native-wb-code-line:${invocationDigest}:${index}`,
      content: lineContent,
    };
  });
}

function codeEditAffected(elementId: string, edit: WhiteboardCodeLinesEdit): MutationAffected {
  const targetLineIds = 'lineId' in edit ? [edit.lineId] : edit.lineIds;
  const resultLineIds = 'lines' in edit ? edit.lines.map((line) => line.id) : [];
  return {
    elementId,
    operation: edit.kind,
    targetLineIds,
    resultLineIds,
  };
}

// The page flag routes a write. Element builders validate only their own geometry or content.
function splitPageTurn(args: unknown, allowPageTurns?: boolean) {
  if (!allowPageTurns || !args || typeof args !== 'object' || !Object.hasOwn(args, 'newPage'))
    return { stroke: args };
  const { newPage, ...stroke } = args as Record<string, unknown>;
  if (typeof newPage !== 'boolean') throw new Error('newPage must be a boolean.');
  return { stroke, newPage };
}

function elementMutationTool<TParams>(
  opts: NativeWhiteboardToolOptions,
  config: {
    name: string;
    label: string;
    description: string;
    parameters: TObject;
    prepare: (args: unknown) => TParams;
    createElement: (params: TParams, invocationDigest: string) => PPTElement;
  },
): AgentTool {
  return {
    name: config.name,
    label: config.label,
    description: `${config.description} For a user-visible drawing request, call wb_open before this tool even if Browser visibility is unknown. Drawing remains allowed when visibility is closed, and this mutation tool never changes visibility itself.${opts.service.rehearsal ? ` ${REHEARSAL_DESCRIPTION}` : ''}`,
    parameters: opts.allowPageTurns
      ? Type.Object(
          {
            ...config.parameters.properties,
            newPage: Type.Optional(
              Type.Boolean({
                description:
                  'Set true only on the first stroke of a replacement page. This stroke and the page turn are saved together.',
              }),
            ),
          },
          { additionalProperties: false },
        )
      : config.parameters,
    executionMode: 'sequential',
    prepareArguments: (args) => {
      const { stroke, newPage } = splitPageTurn(args, opts.allowPageTurns);
      const prepared = config.prepare(stroke);
      return newPage === undefined ? prepared : { ...prepared, newPage };
    },
    execute: async (toolCallId, rawParams, signal) => {
      if (signal?.aborted) throw abortReason(signal);
      const { stroke, newPage } = splitPageTurn(rawParams, opts.allowPageTurns);
      const params = stroke as TParams;
      const invocationDigest = invocationDigestFor(opts, toolCallId);
      let element: PPTElement;
      try {
        element = config.createElement(params, invocationDigest);
      } catch (error) {
        if (error instanceof WhiteboardShapeInputError) {
          return failedResult('INVALID_WHITEBOARD_SHAPE', error.message, {
            error: error.geometryError,
          });
        }
        return failedResult(
          'WHITEBOARD_ELEMENT_BUILD_FAILED',
          'Whiteboard element construction failed; no mutation was accepted.',
        );
      }
      const payload = runtimePayload(invocationDigest, {
        kind: newPage ? 'page_started' : 'element_added',
        element,
      });
      return settleWhiteboardMutation(
        opts,
        payload,
        (state, replayed) => {
          if (replayed) {
            return element.type === 'table'
              ? { element, estimatedContent: estimateTableContent(element) }
              : { element };
          }
          const elements = state.whiteboard?.elements;
          if (!elements) return null;
          const affected = elements.find(
            (candidate) => candidate.id === element.id && candidate.type === element.type,
          );
          if (!affected) return null;
          if (affected.type === 'table') {
            // Advisory only: intersecting layout boxes do not imply hidden glyphs.
            const estimatedContent = estimateTableContent(affected);
            const ids = intersectingTextIds(
              estimatedContent,
              elements,
              opts.observation.textBounds,
            );
            return {
              element: affected,
              estimatedContent,
              ...(ids.length ? { intersectingTextIds: ids } : {}),
            };
          }
          return { element: affected };
        },
        signal,
      );
    },
  };
}

function isNonEmptyRectangularMatrix(data: readonly (readonly string[])[]): boolean {
  const columns = data[0]?.length ?? 0;
  return columns > 0 && data.every((row) => row.length === columns);
}

export function buildNativeWhiteboardTools(opts: NativeWhiteboardToolOptions): AgentTool[] {
  const allowed = new Set(opts.agent.allowedActions);
  if (!hasNativeWhiteboardAction(opts.agent.allowedActions)) return [];
  const hasMutation = hasNativeWhiteboardMutation(opts.agent.allowedActions);
  // A rehearsal is not the shared board yet, so its tools do not call it authoritative or durable.
  const rehearsal = opts.service.rehearsal === true;
  const boardName = rehearsal ? 'learner whiteboard' : 'authoritative learner whiteboard';
  const mutationName = rehearsal ? 'This mutation' : 'This durable mutation';
  const rehearsalNote = rehearsal ? ` ${REHEARSAL_DESCRIPTION}` : '';

  const tools: AgentTool[] = [
    {
      name: 'wb_read',
      label: 'Read whiteboard',
      description: rehearsal
        ? "Read this response's private whiteboard rehearsal: the learner's board plus edits rehearsed earlier in this response, which the learner sees only when playback reaches them. Panel visibility is sampled only at the start of this chat request. Closed visibility never blocks drawing and does not require wb_open first."
        : 'Read current whiteboard content. Panel visibility is sampled only at the start of this chat request. Closed visibility never blocks durable drawing and does not require wb_open first.',
      parameters: EmptyParams,
      executionMode: 'sequential',
      prepareArguments: (args) => strictArguments<EmptyParams>(EmptyParams, args, new Set()),
      execute: async (_toolCallId, _params, signal) => {
        try {
          const state = await opts.service.read(opts.stageId);
          if (signal?.aborted) throw abortReason(signal);
          // Calls already planned in this reply did not see this result; it applies next request.
          opts.observation.report(state.lastSeq);
          const board = durableReadResult(state);
          const result = {
            ...(rehearsal
              ? {
                  rehearsal: {
                    ...board,
                    pending:
                      'Private to this response. Edits rehearsed in this response appear to the learner only when playback reaches them.',
                  },
                }
              : { durable: board }),
            presentation: {
              source: 'request_start_snapshot',
              visibility: requestStartVisibility(opts.requestStartWhiteboardOpen),
              drawingAllowedWhenVisibilityClosed: true,
            },
          };
          return textResult(JSON.stringify(result), result);
        } catch (error) {
          if (isAbort(error, signal)) throw abortReason(signal!);
          return failedResult('WHITEBOARD_READ_FAILED', 'Whiteboard read failed.');
        }
      },
    },
  ];

  const effectTool = (name: 'wb_open' | 'wb_close'): AgentTool<typeof EmptyParams> => ({
    name,
    label: name === 'wb_open' ? 'Open whiteboard' : 'Close whiteboard',
    description:
      name === 'wb_open'
        ? `Request a best-effort UI-only whiteboard open effect. This does not create or mutate ${rehearsal ? '' : 'durable '}whiteboard state and never completes a drawing request. If drawing was requested, continue in the same Child with wb_read and the required wb_draw_* tool before confirming.`
        : 'Request a best-effort UI-only whiteboard close effect. Do not close merely because drawing is complete.',
    parameters: EmptyParams,
    executionMode: 'sequential',
    prepareArguments: (args) => strictArguments<EmptyParams>(EmptyParams, args, new Set()),
    execute: async (_toolCallId, _params, signal) => {
      if (signal?.aborted) throw abortReason(signal);
      await opts.send({
        type: 'whiteboard',
        data: {
          kind: name === 'wb_open' ? 'open' : 'close',
          stageId: opts.stageId,
          manualVisibilityRevision: opts.requestStartManualVisibilityRevision,
        },
      });
      if (signal?.aborted) throw abortReason(signal);
      return textResult(
        name === 'wb_open'
          ? 'Open requested. The learner can override it. Do not say the board is open. Describe its contents directly. This did not draw or mutate any element. If drawing was requested, continue in the same Child with wb_read and the required wb_draw_* tool before confirming.'
          : 'Close requested. The learner can override it. Do not say the board is closed.',
        { actionName: name, dispatchedAction: true },
      );
    },
  });

  if (hasMutation || allowed.has('wb_open')) tools.push(effectTool('wb_open'));

  if (allowed.has('wb_draw_text')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawTextParams>(opts, {
        name: 'wb_draw_text',
        label: 'Draw whiteboard text',
        description: `Append one plain-text element to the ${boardName}. Supply plain text, not HTML markup or HTML entities.`,
        parameters: NativeWhiteboardDrawTextParams,
        prepare: (args) =>
          strictArguments<NativeWhiteboardDrawTextParams>(
            NativeWhiteboardDrawTextParams,
            args,
            DRAW_TEXT_KEYS,
          ),
        createElement: (params, invocationDigest): PPTTextElement => ({
          id: `native-wb-element:${invocationDigest}`,
          type: 'text',
          left: params.x,
          top: params.y,
          width: params.width ?? 400,
          height: params.height ?? 100,
          rotate: 0,
          content: paragraphHtml(params.content, params.fontSize ?? 18),
          defaultFontName: 'Microsoft YaHei',
          defaultColor: params.color ?? '#333333',
        }),
      }),
    );
  }

  if (allowed.has('wb_draw_shape')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawShapeParams>(opts, {
        name: 'wb_draw_shape',
        label: 'Draw whiteboard shape',
        description: `Append an SVG path to the ${boardName}. rotate is a finite angle in degrees about the box center (default 0); x/y locate the unrotated upper-left corner. Every shape requires path d data and positive viewBox [w,h]; width/height scale path coordinates. Default fill is #5b9bd5 with no stroke; use fillColor:"transparent" and stroke:{color,width,style?} for open curves. Close filled polygons with Z. Invalid paths return a field, code and optional character position; correct the input and retry.`,
        parameters: NativeWhiteboardDrawShapeParams,
        prepare: prepareShapeArguments,
        createElement: (args, invocationDigest): PPTShapeElement => {
          // Also validate direct executor calls before append or session creation.
          const params = prepareShapeArguments(args);
          return {
            id: `native-wb-element:${invocationDigest}`,
            type: 'shape',
            viewBox: params.viewBox,
            path: params.path,
            left: params.x,
            top: params.y,
            width: params.width,
            height: params.height,
            rotate: params.rotate ?? 0,
            fill: params.fillColor ?? '#5b9bd5',
            ...(params.stroke
              ? { outline: { ...params.stroke, style: params.stroke.style ?? 'solid' } }
              : {}),
            fixedRatio: false,
          };
        },
      }),
    );
  }

  if (allowed.has('wb_draw_chart')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawChartParams>(opts, {
        name: 'wb_draw_chart',
        label: 'Draw whiteboard chart',
        description: `Append one chart to the ${boardName}.`,
        parameters: NativeWhiteboardDrawChartParams,
        prepare: (args) => {
          const params = strictArguments<NativeWhiteboardDrawChartParams>(
            NativeWhiteboardDrawChartParams,
            args,
            DRAW_CHART_KEYS,
          );
          if (params.chartType === 'scatter') {
            const { series } = params.data;
            if (series.length !== 2) {
              throw new Error(
                `Scatter data.series requires exactly two series [X, Y] (received ${series.length}).`,
              );
            }
            const [x, y] = series;
            if (x.length !== y.length) {
              const missing = x.length < y.length ? 'X' : 'Y';
              throw new Error(
                `Scatter data.series requires equal-length X and Y arrays (missing ${missing} at point ${Math.min(x.length, y.length) + 1}).`,
              );
            }
          }
          if (params.chartType === 'radar' && params.data.labels.length === 0) {
            throw new Error('Native whiteboard arguments must match the strict schema.');
          }
          return params;
        },
        createElement: (params, invocationDigest): PPTChartElement => ({
          id: `native-wb-element:${invocationDigest}`,
          type: 'chart',
          left: params.x,
          top: params.y,
          width: params.width,
          height: params.height,
          rotate: 0,
          chartType: params.chartType,
          data: params.data,
          themeColors: params.themeColors ?? DEFAULT_CHART_THEME,
        }),
      }),
    );
  }

  if (allowed.has('wb_draw_latex')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawLatexParams>(opts, {
        name: 'wb_draw_latex',
        label: 'Draw whiteboard LaTeX',
        description: `Append one rendered LaTeX formula to the ${boardName}.`,
        parameters: NativeWhiteboardDrawLatexParams,
        prepare: (args) =>
          strictArguments<NativeWhiteboardDrawLatexParams>(
            NativeWhiteboardDrawLatexParams,
            args,
            DRAW_LATEX_KEYS,
          ),
        createElement: (params, invocationDigest): PPTLatexElement => ({
          id: `native-wb-element:${invocationDigest}`,
          type: 'latex',
          left: params.x,
          top: params.y,
          width: params.width ?? 400,
          height: params.height ?? 80,
          rotate: 0,
          latex: params.latex,
          html: katex.renderToString(
            params.latex,
            safeKatexOptions({
              throwOnError: false,
              displayMode: true,
              output: 'html',
            }),
          ),
          color: params.color ?? '#000000',
          fixedRatio: true,
        }),
      }),
    );
  }

  if (allowed.has('wb_draw_table')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawTableParams>(opts, {
        name: 'wb_draw_table',
        label: 'Draw whiteboard table',
        description:
          'Append one rectangular table. Keep the requested frame. Allow at least 36px per row plus the border. estimatedContent and intersectingTextIds use this lower bound. For subsequent placement check the latest tableBounds by id: content includes overflow, onPaper is clipped. Estimates may miss wrapping.',
        parameters: NativeWhiteboardDrawTableParams,
        prepare: (args) => {
          const params = strictArguments<NativeWhiteboardDrawTableParams>(
            NativeWhiteboardDrawTableParams,
            args,
            DRAW_TABLE_KEYS,
          );
          if (!isNonEmptyRectangularMatrix(params.data)) {
            throw new Error('Native whiteboard arguments must match the strict schema.');
          }
          return params;
        },
        createElement: (params, invocationDigest): PPTTableElement => {
          const columnCount = params.data[0]!.length;
          return {
            id: `native-wb-element:${invocationDigest}`,
            type: 'table',
            left: params.x,
            top: params.y,
            width: params.width,
            height: params.height,
            rotate: 0,
            colWidths: Array.from({ length: columnCount }, () => 1 / columnCount),
            cellMinHeight: 36,
            data: params.data.map((row, rowIndex) =>
              row.map((cell, columnIndex) => ({
                id: `native-wb-table-cell:${invocationDigest}:${rowIndex}:${columnIndex}`,
                colspan: 1,
                rowspan: 1,
                text: escapeText(cell),
              })),
            ),
            outline: params.outline ?? { width: 2, style: 'solid', color: '#eeece1' },
            ...(params.theme
              ? {
                  theme: {
                    color: params.theme.color,
                    rowHeader: true,
                    rowFooter: false,
                    colHeader: false,
                    colFooter: false,
                  },
                }
              : {}),
          };
        },
      }),
    );
  }

  if (allowed.has('wb_draw_line')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawLineParams>(opts, {
        name: 'wb_draw_line',
        label: 'Draw whiteboard line',
        description: `Append one line or arrow to the ${boardName}.`,
        parameters: NativeWhiteboardDrawLineParams,
        prepare: (args) => {
          const params = strictArguments<NativeWhiteboardDrawLineParams>(
            NativeWhiteboardDrawLineParams,
            args,
            DRAW_LINE_KEYS,
          );
          if (params.startX === params.endX && params.startY === params.endY) {
            throw new Error(
              'wb_draw_line requires distinct start and end points. Change an endpoint or skip this line.',
            );
          }
          return params;
        },
        createElement: (params, invocationDigest): PPTLineElement => {
          const left = Math.min(params.startX, params.endX);
          const top = Math.min(params.startY, params.endY);
          return {
            id: `native-wb-element:${invocationDigest}`,
            type: 'line',
            left,
            top,
            width: params.width ?? 2,
            start: [params.startX - left, params.startY - top],
            end: [params.endX - left, params.endY - top],
            style: params.style ?? 'solid',
            color: params.color ?? '#333333',
            points: params.points ? [params.points[0]!, params.points[1]!] : ['', ''],
          };
        },
      }),
    );
  }

  if (allowed.has('wb_draw_code')) {
    tools.push(
      elementMutationTool<NativeWhiteboardDrawCodeParams>(opts, {
        name: 'wb_draw_code',
        label: 'Draw whiteboard code',
        description: `Append one syntax-highlighted code block to the ${boardName}.`,
        parameters: NativeWhiteboardDrawCodeParams,
        prepare: (args) =>
          strictArguments<NativeWhiteboardDrawCodeParams>(
            NativeWhiteboardDrawCodeParams,
            args,
            DRAW_CODE_KEYS,
          ),
        createElement: (params, invocationDigest): PPTCodeElement => ({
          id: `native-wb-element:${invocationDigest}`,
          type: 'code',
          language: params.language,
          lines: params.code.split('\n').map((content, index) => ({
            id: `native-wb-code-line:${invocationDigest}:${index}`,
            content,
          })),
          ...(params.fileName ? { fileName: params.fileName } : {}),
          showLineNumbers: true,
          fontSize: 14,
          left: params.x,
          top: params.y,
          width: params.width ?? 500,
          height: params.height ?? 300,
          rotate: 0,
        }),
      }),
    );
  }

  if (allowed.has('wb_delete')) {
    tools.push({
      name: 'wb_delete',
      label: 'Delete whiteboard element',
      description: `Delete exactly one element selected by elementId from the latest wb_read or fresh whiteboard tail state. ${mutationName} works while the whiteboard is closed and never changes visibility.${rehearsalNote}`,
      parameters: NativeWhiteboardDeleteParams,
      executionMode: 'sequential',
      prepareArguments: (args) =>
        strictArguments<NativeWhiteboardDeleteParams>(
          NativeWhiteboardDeleteParams,
          args,
          DELETE_KEYS,
        ),
      execute: async (toolCallId, rawParams, signal) => {
        if (signal?.aborted) throw abortReason(signal);
        const params = rawParams as NativeWhiteboardDeleteParams;
        const invocationDigest = invocationDigestFor(opts, toolCallId);
        return settleWhiteboardMutation(
          opts,
          runtimePayload(invocationDigest, {
            kind: 'element_deleted',
            elementId: params.elementId,
          }),
          () => ({ elementId: params.elementId }),
          signal,
        );
      },
    });
  }

  if (allowed.has('wb_clear')) {
    tools.push({
      name: 'wb_clear',
      label: 'Clear whiteboard elements',
      description: `Remove all elements while preserving the ${rehearsal ? '' : 'authoritative '}whiteboard and its metadata. A missing or already-empty board is a successful no-op with no projection, and this tool never changes visibility.${rehearsalNote}`,
      parameters: EmptyParams,
      executionMode: 'sequential',
      prepareArguments: (args) => strictArguments<EmptyParams>(EmptyParams, args, new Set()),
      execute: async (toolCallId, _params, signal) => {
        if (signal?.aborted) throw abortReason(signal);
        const invocationDigest = invocationDigestFor(opts, toolCallId);
        return settleWhiteboardMutation(
          opts,
          runtimePayload(invocationDigest, { kind: 'elements_cleared' }),
          () => ({ cleared: true }),
          signal,
        );
      },
    });
  }

  if (allowed.has('wb_edit_code')) {
    tools.push({
      name: 'wb_edit_code',
      label: 'Edit whiteboard code lines',
      description: `Insert, delete, or replace lines in one code element using element and line IDs from the latest wb_read or fresh whiteboard tail state. Use lineId for insert_before/insert_after and lineIds (an array even for one line) for replace_lines/delete_lines. Never send both. Content may contain blank lines. ${mutationName} works while closed and never changes visibility.${rehearsalNote}`,
      parameters: NativeWhiteboardEditCodeParams,
      executionMode: 'sequential',
      prepareArguments: prepareCodeEditArguments,
      execute: async (toolCallId, rawParams, signal) => {
        if (signal?.aborted) throw abortReason(signal);
        const params = rawParams as NativeWhiteboardEditCodeParams;
        const invocationDigest = invocationDigestFor(opts, toolCallId);
        let edit: WhiteboardCodeLinesEdit;
        if (params.operation === 'insert_after' || params.operation === 'insert_before') {
          edit = {
            kind: params.operation,
            lineId: params.lineId,
            lines: codeLines(params.content, invocationDigest),
          };
        } else if (params.operation === 'delete_lines') {
          edit = { kind: params.operation, lineIds: params.lineIds };
        } else {
          edit = {
            kind: params.operation,
            lineIds: params.lineIds,
            lines: codeLines(params.content, invocationDigest, params.lineIds),
          };
        }
        return settleWhiteboardMutation(
          opts,
          runtimePayload(invocationDigest, {
            kind: 'code_lines_edited',
            elementId: params.elementId,
            edit,
          }),
          () => codeEditAffected(params.elementId, edit),
          signal,
        );
      },
    });
  }

  if (hasMutation || allowed.has('wb_close')) tools.push(effectTool('wb_close'));
  return tools;
}
