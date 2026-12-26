import {
  validateRuntimeRecord,
  type CodeLine,
  type RuntimeRecord,
  type Whiteboard,
} from '@openmaic/dsl';

import { normalizeWhiteboardViewportRatio } from '@/lib/whiteboard/viewport';

import {
  WhiteboardRuntimeCodeLineIdConflictError,
  WhiteboardRuntimeCodeLineNotFoundError,
  WhiteboardRuntimeElementNotFoundError,
  WhiteboardRuntimeElementTypeMismatchError,
  WhiteboardRuntimeNoChangeError,
  type FoldedWhiteboardRuntimeDetails,
  type FoldedWhiteboardRuntimeState,
  type Sha256Digest,
  type WhiteboardRuntimeOperationV1,
  type WhiteboardRuntimePayloadV1,
} from './types';
import {
  assertWhiteboardRuntimePayload,
  canonicalJson,
  cloneCanonicalJson,
  normalizeAndValidateWhiteboardElement,
  sha256Canonical,
} from './validate';

function immutableClone<T>(value: T): T {
  const cloned = cloneCanonicalJson(value);
  const freeze = (input: unknown): void => {
    if (typeof input !== 'object' || input === null || Object.isFrozen(input)) return;
    for (const child of Object.values(input)) freeze(child);
    Object.freeze(input);
  };
  freeze(cloned);
  return cloned;
}

const RUNTIME_WHITEBOARD_ID_NAMESPACE = 'openmaic.whiteboard-runtime-board.v1';

async function deriveRuntimeWhiteboardId(sessionId: string): Promise<string> {
  const digest = await sha256Canonical({
    namespace: RUNTIME_WHITEBOARD_ID_NAMESPACE,
    sessionId,
  });
  return `runtime-whiteboard:${digest.slice('sha256:'.length)}`;
}

export async function applyWhiteboardRuntimeOperation(
  sessionId: string,
  current: Whiteboard | null,
  operation: WhiteboardRuntimeOperationV1,
): Promise<Whiteboard> {
  return applyOperation(sessionId, current, operation, false);
}

async function applyOperation(
  sessionId: string,
  current: Whiteboard | null,
  operation: WhiteboardRuntimeOperationV1,
  internal: boolean,
): Promise<Whiteboard> {
  const snapshot = immutableClone(operation);
  if (snapshot.kind === 'legacy_snapshot_imported') {
    if (current !== null) throw new Error('WHITEBOARD_RUNTIME_IMPORT_AFTER_STATE');
    const whiteboard = snapshot.whiteboard;
    // viewportRatio is height/width; repair an inverted persisted value
    // (> 1, i.e. 16:9 written as width/height) so the board projects landscape.
    return immutableClone({
      ...whiteboard,
      viewportRatio: normalizeWhiteboardViewportRatio(whiteboard.viewportRatio),
    });
  }

  if (snapshot.kind === 'element_added' || snapshot.kind === 'page_started') {
    if (current?.elements.some((element) => element.id === snapshot.element.id)) {
      throw new Error('WHITEBOARD_RUNTIME_ELEMENT_ALREADY_EXISTS');
    }
    if (current === null) {
      return immutableClone({
        id: await deriveRuntimeWhiteboardId(sessionId),
        viewportSize: 1000,
        viewportRatio: 0.5625,
        elements: [snapshot.element],
        background: { type: 'solid', color: '#ffffff' },
        animations: [],
      });
    }
    const elements =
      snapshot.kind === 'page_started'
        ? [snapshot.element]
        : [...current.elements, snapshot.element];
    if (internal) {
      // Only replay owns the deeply frozen prior frame and element.
      Object.freeze(elements);
      return Object.freeze({ ...current, elements });
    }
    return immutableClone({ ...current, elements });
  }

  if (snapshot.kind === 'elements_cleared') {
    if (current === null) throw new WhiteboardRuntimeNoChangeError('whiteboard_missing');
    if (current.elements.length === 0) {
      throw new WhiteboardRuntimeNoChangeError('whiteboard_empty');
    }
    return immutableClone({ ...current, elements: [] });
  }

  if (current === null) {
    throw new WhiteboardRuntimeElementNotFoundError(snapshot.elementId);
  }
  const elementIndex = current.elements.findIndex((element) => element.id === snapshot.elementId);
  if (elementIndex === -1) {
    throw new WhiteboardRuntimeElementNotFoundError(snapshot.elementId);
  }

  if (snapshot.kind === 'element_deleted') {
    return immutableClone({
      ...current,
      elements: current.elements.filter((_element, index) => index !== elementIndex),
    });
  }

  const element = current.elements[elementIndex]!;
  if (element.type !== 'code') {
    throw new WhiteboardRuntimeElementTypeMismatchError(snapshot.elementId, element.type);
  }
  const lines = [...element.lines];
  const edit = snapshot.edit;
  const targetLineIds = 'lineId' in edit ? [edit.lineId] : edit.lineIds;
  const knownLineIds = new Set(lines.map((line) => line.id));
  const missingLineId = targetLineIds.find((lineId) => !knownLineIds.has(lineId));
  if (missingLineId !== undefined) {
    throw new WhiteboardRuntimeCodeLineNotFoundError(snapshot.elementId, missingLineId);
  }

  const assertIntroducedLineIdsDoNotConflict = (
    retainedLines: readonly CodeLine[],
    introducedLines: readonly CodeLine[],
  ): void => {
    const retainedIds = new Set(retainedLines.map((line) => line.id));
    const introducedIds = new Set<string>();
    for (const line of introducedLines) {
      if (retainedIds.has(line.id) || introducedIds.has(line.id)) {
        throw new WhiteboardRuntimeCodeLineIdConflictError(snapshot.elementId, line.id);
      }
      introducedIds.add(line.id);
    }
  };

  let editedLines: CodeLine[];
  if ('lineId' in edit) {
    assertIntroducedLineIdsDoNotConflict(lines, edit.lines);
    editedLines = [...lines];
    const referenceIndex = editedLines.findIndex((line) => line.id === edit.lineId);
    editedLines.splice(
      edit.kind === 'insert_after' ? referenceIndex + 1 : referenceIndex,
      0,
      ...edit.lines,
    );
  } else if (edit.kind === 'delete_lines') {
    const deleted = new Set(edit.lineIds);
    editedLines = lines.filter((line) => !deleted.has(line.id));
  } else {
    // Anchor replacement at the earliest targeted line in document order,
    // remove all targets, then insert the host-supplied replacement lines exactly.
    const replaced = new Set(edit.lineIds);
    const firstIndex = lines.findIndex((line) => replaced.has(line.id));
    editedLines = lines.filter((line) => !replaced.has(line.id));
    assertIntroducedLineIdsDoNotConflict(editedLines, edit.lines);
    editedLines.splice(firstIndex, 0, ...edit.lines);
  }
  const editedElement = { ...element, lines: editedLines };
  // The edited element may have been stored before the schema carried value rules.
  const normalizedElement = normalizeAndValidateWhiteboardElement(editedElement, 'stored');
  if (canonicalJson(normalizedElement) !== canonicalJson(editedElement)) {
    throw new Error('WHITEBOARD_RUNTIME_CODE_ELEMENT_NOT_CANONICAL');
  }
  const elements = [...current.elements];
  elements[elementIndex] = editedElement;
  return immutableClone({ ...current, elements });
}

export async function foldWhiteboardRuntimeRecords(
  sessionId: string,
  records: readonly RuntimeRecord[],
): Promise<FoldedWhiteboardRuntimeDetails> {
  return foldRecords(sessionId, records);
}

export interface WhiteboardRuntimeHistoryPage {
  /** Tail sequence of the nonempty board immediately before a clear. */
  beforeClearSeq: number;
  whiteboard: Whiteboard;
}

type ObserveBoardChange = (
  seq: number,
  operation: WhiteboardRuntimeOperationV1,
  current: Whiteboard,
) => void;

/**
 * Replay with exactly the normal fold's validation and duplicate handling.
 * Capture immutable nonempty boards before successful clears, in seq order;
 * the final/current board is returned in state and is never a history page.
 */
export async function foldWhiteboardRuntimeRecordsWithHistory(
  sessionId: string,
  records: readonly RuntimeRecord[],
  onChange?: ObserveBoardChange,
): Promise<{ state: FoldedWhiteboardRuntimeDetails; pages: WhiteboardRuntimeHistoryPage[] }> {
  const pages: WhiteboardRuntimeHistoryPage[] = [];
  const state = await foldRecords(sessionId, records, (page) => pages.push(page), onChange);
  return { state, pages };
}

async function foldRecords(
  sessionId: string,
  records: readonly RuntimeRecord[],
  onClear?: (page: WhiteboardRuntimeHistoryPage) => void,
  onChange?: ObserveBoardChange,
): Promise<FoldedWhiteboardRuntimeDetails> {
  let whiteboard: FoldedWhiteboardRuntimeState['whiteboard'] = null;
  const operations: Record<string, Readonly<{ digest: Sha256Digest; seq: number }>> = Object.create(
    null,
  ) as Record<string, Readonly<{ digest: Sha256Digest; seq: number }>>;

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (!validateRuntimeRecord(record).valid) {
      throw new Error('WHITEBOARD_RUNTIME_RECORD_ENVELOPE_INVALID');
    }
    if (
      Object.hasOwn(record, 'sceneId') ||
      Object.hasOwn(record, 'actionIndex') ||
      Object.hasOwn(record, 'subAnchor')
    ) {
      throw new Error('WHITEBOARD_RUNTIME_RECORD_ANCHOR_INVALID');
    }
    if (record.sessionId !== sessionId) {
      throw new Error('WHITEBOARD_RUNTIME_RECORD_SESSION_MISMATCH');
    }
    if (record.seq !== index) throw new Error('WHITEBOARD_RUNTIME_RECORD_SEQUENCE_INVALID');
    // Stored records were checked against the schema of their time: replay
    // checks structure and types, not the value rules added since.
    assertWhiteboardRuntimePayload(record.payload, 'stored');
    const payload = immutableClone(record.payload as WhiteboardRuntimePayloadV1);
    if (record.id !== payload.operationId) {
      throw new Error('WHITEBOARD_RUNTIME_RECORD_OPERATION_ID_MISMATCH');
    }
    const digest = await sha256Canonical(payload);
    const previous = operations[payload.operationId];
    if (previous) {
      if (previous.digest !== digest) throw new Error('WHITEBOARD_RUNTIME_OPERATION_CONFLICT');
      continue;
    }
    operations[payload.operationId] = Object.freeze({ digest, seq: record.seq });
    const previousBoard = whiteboard;
    whiteboard = await applyOperation(sessionId, whiteboard, payload.operation, true);
    onChange?.(record.seq, payload.operation, whiteboard);
    if (
      (payload.operation.kind === 'elements_cleared' ||
        payload.operation.kind === 'page_started') &&
      previousBoard?.elements.length
    ) {
      onClear?.({ beforeClearSeq: record.seq - 1, whiteboard: previousBoard });
    }
  }

  return Object.freeze({
    sessionId,
    whiteboard,
    lastSeq: records.at(-1)?.seq ?? null,
    operations: Object.freeze(operations),
  });
}

export function publicWhiteboardRuntimeState(
  details: FoldedWhiteboardRuntimeDetails,
): FoldedWhiteboardRuntimeState {
  return Object.freeze({
    sessionId: details.sessionId,
    whiteboard: details.whiteboard,
    lastSeq: details.lastSeq,
  });
}

export const EMPTY_WHITEBOARD_RUNTIME_STATE: FoldedWhiteboardRuntimeState = Object.freeze({
  sessionId: null,
  whiteboard: null,
  lastSeq: null,
});
