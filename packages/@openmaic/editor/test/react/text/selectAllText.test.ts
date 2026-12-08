// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { textSchema } from '../../../src/react/text/prosemirror/schema';
import {
  createTextDocument,
  serializeTextDocument,
} from '../../../src/react/text/prosemirror/document';
import { selectAllText } from '../../../src/react/text/prosemirror/utils';

function selectAllThenType(html: string, text: string): string {
  let state = EditorState.create({ schema: textSchema, doc: createTextDocument(html) });
  selectAllText(state, (tr) => {
    state = state.apply(tr);
  });
  expect(state.selection).toBeInstanceOf(TextSelection);
  state = state.apply(state.tr.insertText(text));
  return serializeTextDocument(state.doc);
}

describe('selectAllText', () => {
  it('keeps paragraph alignment and inline marks when typing over a plain paragraph', () => {
    const output = selectAllThenType(
      '<p style="text-align:center"><strong><span style="color:#ff0000">Heading</span></strong></p>',
      'X',
    );
    const host = document.createElement('div');
    host.innerHTML = output;
    const paragraph = host.querySelector('p');
    expect(paragraph?.style.textAlign).toBe('center');
    expect(paragraph?.textContent).toBe('X');
    expect(host.querySelector('strong')?.textContent).toBe('X');
  });

  it('keeps an imported inset container when typing over its text', () => {
    const output = selectAllThenType(
      '<div style="padding:4.8px 9.6px"><p style="text-align:center"><em>Body</em></p></div>',
      'Y',
    );
    expect(output).toContain('padding');
    const host = document.createElement('div');
    host.innerHTML = output;
    expect(host.querySelector('p')?.style.textAlign).toBe('center');
    expect(host.querySelector('em')?.textContent).toBe('Y');
  });

  it('selects every paragraph of a multi-paragraph document', () => {
    let state = EditorState.create({
      schema: textSchema,
      doc: createTextDocument('<p>one</p><p>two</p>'),
    });
    selectAllText(state, (tr) => {
      state = state.apply(tr);
    });
    expect(state.doc.textBetween(state.selection.from, state.selection.to, '\n')).toBe('one\ntwo');
  });
});
