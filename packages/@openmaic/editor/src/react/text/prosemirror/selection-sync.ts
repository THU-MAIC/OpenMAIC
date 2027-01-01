import type { Transaction } from 'prosemirror-state';

/** Report toolbar format attributes whenever selection, stored marks, or document content changed. */
export function shouldPushAttrs(tr: Transaction): boolean {
  return tr.selectionSet || tr.docChanged || tr.storedMarksSet;
}
