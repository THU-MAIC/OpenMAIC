import { useLayoutEffect, useReducer, useState } from 'react';
import { createMentionList } from './use-inline-mentions';
import type { WorkbenchMaterial } from '@/lib/workbench/session-store';
import type { SeedCourseAsk } from '@/lib/workbench/draft-course-title';

let nextDraftId = 0;

// Keep the same object through promotion so pending callbacks still address
// their original draft. Only committed navigation changes the owner mapping.
export function useComposerDraft(owner: string | null, promoteFrom: string | null) {
  const [drafts] = useState(() => new Map<string | null, ReturnType<typeof createDraft>>());
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const key = promoteFrom ?? owner;
  const draft = drafts.get(key) ?? createDraft(refresh);
  useLayoutEffect(() => {
    if (promoteFrom) drafts.delete(promoteFrom);
    drafts.set(owner, draft);
  }, [drafts, draft, owner, promoteFrom]);
  return draft;
}

function createDraft(refresh: () => void) {
  const id = ++nextDraftId;
  const fields = {
    draft: '',
    caret: 0,
    caretBesideChip: false,
    slashDismissed: null as string | null,
    mentionDismissed: null as string | null,
  };
  function setter<K extends keyof typeof fields>(key: K) {
    return (value: (typeof fields)[K]) => {
      if (fields[key] === value) return;
      fields[key] = value;
      refresh();
    };
  }
  return {
    id,
    fields,
    setDraft: setter('draft'),
    setCaret: setter('caret'),
    setCaretBesideChip: setter('caretBesideChip'),
    setSlashDismissed: setter('slashDismissed'),
    setMentionDismissed: setter('mentionDismissed'),
    mentions: createMentionList(),
    pickedMaterials: new Map<string, WorkbenchMaterial>(),
    // Navigation keeps this draft. A reset or a later send replaces its pending message.
    pendingMessage: { current: null as symbol | null },
    pendingCaret: { current: null as number | null },
    seededCourse: { current: null as { stageId: string; text: string } | null },
    seededAsk: { current: null as SeedCourseAsk | null },
  };
}
