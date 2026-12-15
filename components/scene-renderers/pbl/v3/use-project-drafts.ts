'use client';
import { useCallback, useEffect, useState, type SetStateAction } from 'react';
import { z } from 'zod';

const bufferSchema = z.object({
  changes: z
    .array(
      z.object({
        start: z.number().int().positive(),
        end: z.number().int().positive(),
        kind: z.enum(['added', 'modified', 'deleted']),
      }),
    )
    .optional(),
  text: z.string(),
  saved: z.string(),
  hash: z.string(),
  environment: z.string(),
});
const editorSchema = z
  .object({
    path: z.string(),
    tabs: z.array(z.string()).max(256),
    buffers: z.record(z.string(), bufferSchema),
  })
  .refine((draft) => draft.tabs.includes(draft.path));
const uiSchema = z
  .object({
    text: z.string(),
    textRevision: z.number().int().nonnegative().default(0),
    pendingMessage: z
      .object({
        id: z.string(),
        text: z.string(),
        suggestionAtRevision: z.number().int().nonnegative().optional(),
        recovery: z
          .object({ revision: z.number().int().nonnegative(), remainder: z.string() })
          .optional(),
      })
      .optional(),
    quizAnswers: z.object({
      key: z.string(),
      values: z.array(z.number().int().nonnegative().nullable()).max(256),
    }),
    decisionDrafts: z
      .record(z.string(), z.object({ chosen: z.string(), rationale: z.string() }))
      .default({}),
    showWorkspace: z.boolean(),
    showAssistant: z.boolean(),
  })
  // Older sessions could save both panes as hidden. Keep the code pane closed
  // and restore the assistant preference without discarding the learner's work.
  .transform((draft) =>
    draft.showWorkspace || draft.showAssistant ? draft : { ...draft, showAssistant: true },
  );
export type EditorBuffer = z.infer<typeof bufferSchema>;
export type EditorDraft = z.infer<typeof editorSchema>;
type StudyDraft = z.infer<typeof uiSchema>;
const emptyEditor = (): EditorDraft => ({ path: 'PLAN.md', tabs: ['PLAN.md'], buffers: {} });
const emptyUi = (): StudyDraft => ({
  text: '',
  textRevision: 0,
  quizAnswers: { key: '', values: [] },
  decisionDrafts: {},
  showWorkspace: true,
  showAssistant: true,
});
// Only local drafts, loaded after the server has resolved an owned study. Never cache
// permissions, execution requests, preview grants or terminal input for replay.
const memory = new Map<string, unknown>();
const changed = 'pbl-local-draft-changed';
const key = (id: string, part: string) => `maic:pbl-draft:v1:${id}:${part}`;
function read<T>(id: string, part: string, schema: z.ZodType<T>, fallback: () => T): T {
  const name = key(id, part);
  try {
    const value = memory.get(name) ?? JSON.parse(window.sessionStorage.getItem(name) ?? 'null');
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : fallback();
  } catch {
    return fallback();
  }
}
function write(id: string, part: string, value: unknown): boolean {
  const name = key(id, part);
  memory.set(name, value); // Scene navigation still works if browser storage is full/unavailable.
  let saved = true;
  try {
    window.sessionStorage.setItem(name, JSON.stringify(value));
  } catch {
    saved = false;
  }
  if (typeof window !== 'undefined')
    window.dispatchEvent(new window.CustomEvent(changed, { detail: name }));
  return saved;
}
export const readEditorDraft = (id: string) => read(id, 'editor', editorSchema, emptyEditor);
export function saveEditorDraft(id: string, draft: EditorDraft) {
  return write(id, 'editor', {
    ...draft,
    // Clean files are reread from the authoritative workspace on return.
    buffers: Object.fromEntries(
      Object.entries(draft.buffers).filter(([, b]) => b.text !== b.saved),
    ),
  });
}
export function hasEditorDraft(id: string) {
  return Object.values(readEditorDraft(id).buffers).some((b) => b.text !== b.saved);
}
export const readPendingMessage = (id: string) => read(id, 'ui', uiSchema, emptyUi).pendingMessage;

/** Acknowledge the submitted version only, including receipts received after scene navigation. */
export function acknowledgeDecisionDraft(
  studyId: string,
  draftKey: string,
  response: { chosen: unknown; rationale?: unknown },
) {
  const draft = read(studyId, 'ui', uiSchema, emptyUi);
  const current = draft.decisionDrafts[draftKey];
  if (
    !current ||
    current.chosen !== response.chosen ||
    current.rationale !== (response.rationale ?? '')
  )
    return true;
  const next = { ...draft.decisionDrafts };
  delete next[draftKey];
  return write(studyId, 'ui', { ...draft, decisionDrafts: next });
}

/** Keep unconfirmed text with the draft; never persist a request for automatic replay. */
export function beginPendingMessage(
  studyId: string,
  id: string,
  text: string,
  fromSuggestion = false,
) {
  const draft = read(studyId, 'ui', uiSchema, emptyUi);
  // Retrying the same command sends only that original text. If failure/reentry
  // had restored it ahead of a newer draft, keep the newer remainder in place.
  const pending = draft.pendingMessage;
  const recoveredRetry =
    pending?.id === id &&
    pending.text === text &&
    pending.recovery?.revision === draft.textRevision;
  const remaining = recoveredRetry ? pending.recovery!.remainder : draft.text;
  const textRevision = draft.textRevision + 1;
  return write(studyId, 'ui', {
    ...draft,
    text: !fromSuggestion && remaining === text && !recoveredRetry ? '' : remaining,
    textRevision,
    pendingMessage: { id, text, ...(fromSuggestion && { suggestionAtRevision: textRevision }) },
  });
}
export function acknowledgePendingMessage(studyId: string, id: string) {
  const draft = read(studyId, 'ui', uiSchema, emptyUi);
  if (draft.pendingMessage?.id !== id) return true;
  const recovery = draft.pendingMessage.recovery;
  const restoreRemainder = recovery?.revision === draft.textRevision;
  return write(studyId, 'ui', {
    ...draft,
    text: restoreRemainder ? recovery!.remainder : draft.text,
    textRevision: draft.textRevision + (restoreRemainder ? 1 : 0),
    pendingMessage: undefined,
  });
}
export function recoverPendingMessage(studyId: string, id: string) {
  const draft = read(studyId, 'ui', uiSchema, emptyUi);
  const pending = draft.pendingMessage;
  if (pending?.id !== id || pending.recovery) return true;
  // A failed suggestion may fill an untouched empty composer, but it never owns
  // the learner's writing, even if its label happens to match the draft.
  if (
    pending.suggestionAtRevision !== undefined &&
    (draft.text !== '' || draft.textRevision !== pending.suggestionAtRevision)
  )
    return write(studyId, 'ui', { ...draft, pendingMessage: undefined });
  // Surface both texts before another send can replace the single pending record.
  const text = draft.text ? `${pending.text}\n\n${draft.text}` : pending.text;
  return write(studyId, 'ui', {
    ...draft,
    text,
    textRevision: draft.textRevision + 1,
    pendingMessage: {
      ...pending,
      recovery: { revision: draft.textRevision + 1, remainder: draft.text },
    },
  });
}
export function useStudyDraft(id: string | undefined, onStorageError: () => void) {
  const [state, setState] = useState<{ id?: string; value: StudyDraft }>({ value: emptyUi() });
  useEffect(() => {
    if (!id) return;
    const restore = () => setState({ id, value: read(id, 'ui', uiSchema, emptyUi) });
    const receive = (event: Event) => {
      if ((event as CustomEvent).detail === key(id, 'ui')) restore();
    };
    restore();
    window.addEventListener(changed, receive);
    return () => window.removeEventListener(changed, receive);
  }, [id]);
  const update = useCallback(
    (change: (previous: StudyDraft) => StudyDraft) => {
      if (!id) return;
      const next = change(read(id, 'ui', uiSchema, emptyUi));
      if (!write(id, 'ui', next)) onStorageError();
    },
    [id, onStorageError],
  );
  const setText = useCallback(
    (next: SetStateAction<string>) =>
      update((previous) => ({
        ...previous,
        text: typeof next === 'function' ? next(previous.text) : next,
        textRevision: previous.textRevision + 1,
      })),
    [update],
  );
  const setQuizAnswers = useCallback(
    (next: SetStateAction<StudyDraft['quizAnswers']>) =>
      update((previous) => {
        const selection = typeof next === 'function' ? next(previous.quizAnswers) : next;
        return {
          ...previous,
          quizAnswers: {
            ...selection,
            values: Array.from(selection.values, (value) => value ?? null),
          },
        };
      }),
    [update],
  );
  const setShowWorkspace = useCallback(
    (visible: boolean) =>
      update((previous) => ({
        ...previous,
        showWorkspace: visible,
        showAssistant: !visible || previous.showAssistant,
      })),
    [update],
  );
  const setDecisionDrafts = useCallback(
    (next: SetStateAction<StudyDraft['decisionDrafts']>) =>
      update((previous) => ({
        ...previous,
        decisionDrafts: typeof next === 'function' ? next(previous.decisionDrafts) : next,
      })),
    [update],
  );
  const setShowAssistant = useCallback(
    (visible: boolean) =>
      update((previous) => ({
        ...previous,
        showAssistant: visible,
        showWorkspace: !visible || previous.showWorkspace,
      })),
    [update],
  );
  return {
    ...(state.id === id ? state.value : emptyUi()),
    restored: state.id === id,
    setText,
    setQuizAnswers,
    setDecisionDrafts,
    setShowWorkspace,
    setShowAssistant,
  };
}
