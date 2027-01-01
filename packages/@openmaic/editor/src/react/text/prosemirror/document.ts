import {
  DOMParser as ProseMirrorDOMParser,
  DOMSerializer,
  type Node as ProseMirrorNode,
} from 'prosemirror-model';
import { textSchema } from './schema';
import { normalizeInlineContainerMarks } from './inlineContainerMarks';

const MARKUP_TAG_RE = /<\/?[a-z][^>]*>|<![^>]*>/i;
const LINE_BREAK_RE = /\r\n?|\n/;

function buildPlainTextFragment(raw: string): DocumentFragment {
  // Decode HTML entities identically to DOM innerHTML, then convert literal
  // line breaks into explicit <br> nodes for ProseMirror hard breaks.
  const entityDecoder = document.createElement('template');
  entityDecoder.innerHTML = raw;
  const decoded = entityDecoder.content.textContent ?? '';

  const fragment = document.createDocumentFragment();
  const lines = decoded.split(LINE_BREAK_RE);
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) fragment.append(document.createElement('br'));
    fragment.append(document.createTextNode(lines[i]));
  }
  return fragment;
}

export function createTextDocument(html: string): ProseMirrorNode {
  const parser = ProseMirrorDOMParser.fromSchema(textSchema);
  let sourceFragment: DocumentFragment;

  if (MARKUP_TAG_RE.test(html)) {
    const template = document.createElement('template');
    template.innerHTML = html;
    sourceFragment = template.content;
  } else {
    sourceFragment = buildPlainTextFragment(html);
  }

  return normalizeInlineContainerMarks(parser.parse(sourceFragment));
}

export function serializeTextDocument(doc: ProseMirrorNode): string {
  const container = document.createElement('div');
  const fragment = DOMSerializer.fromSchema(textSchema).serializeFragment(doc.content);
  container.appendChild(fragment);
  return container.innerHTML;
}
