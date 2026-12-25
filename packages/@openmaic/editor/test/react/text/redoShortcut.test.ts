// @vitest-environment jsdom
import { history, undo } from 'prosemirror-history';
import { keydownHandler } from 'prosemirror-keymap';
import { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { expect, it } from 'vitest';
import { createTextDocument } from '../../../src/react/text/prosemirror/document';
import { buildKeymap } from '../../../src/react/text/prosemirror/plugins/keymap';

const isMac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);

// With Shift held, Chrome reports Z for Ctrl and z for Cmd on a Mac.
it.each([
  ['Shift+Z', { key: 'Z', shiftKey: true, keyCode: 90 }],
  ['Shift+z', { key: 'z', shiftKey: true, keyCode: 90 }],
  ['Y', { key: 'y', keyCode: 89 }],
])('Ctrl or Cmd + %s puts back the text an undo removed', (_name, init) => {
  const doc = createTextDocument('<p>ABCD</p>');
  let state = EditorState.create({ doc, plugins: [history()] });
  const view = {
    get state() {
      return state;
    },
    dispatch: (tr: EditorState['tr']) => {
      state = state.apply(tr);
    },
  } as EditorView;
  view.dispatch(state.tr.insertText('QA', 1));
  undo(state, view.dispatch);
  expect(state.doc.textContent).toBe('ABCD');

  const event = new KeyboardEvent('keydown', { ...init, ctrlKey: !isMac, metaKey: isMac });
  expect(keydownHandler(buildKeymap(state.schema))(view, event)).toBe(true);
  expect(state.doc.textContent).toBe('QAABCD');
});
