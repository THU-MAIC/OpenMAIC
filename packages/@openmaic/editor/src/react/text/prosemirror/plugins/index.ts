import { baseKeymap } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { history } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { Fragment, Slice, type Mark, type Schema } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import {
  normalizeInlineContainerMarks,
  preserveOpenContainerMarks,
  removeInheritedScriptDuplicates,
} from '../inlineContainerMarks';
import { buildInputRules } from './inputrules';
import { buildKeymap } from './keymap';
import { placeholderPlugin } from './placeholder';

export interface PluginOptions {
  placeholder?: string;
}

function createInlineContainerClipboardPlugin(): Plugin {
  return new Plugin({
    props: {
      transformCopied: preserveOpenContainerMarks,
      transformPasted(slice) {
        const normalizedChildren = [];
        for (let i = 0; i < slice.content.childCount; i++) {
          normalizedChildren.push(normalizeInlineContainerMarks(slice.content.child(i)));
        }
        return new Slice(Fragment.fromArray(normalizedChildren), slice.openStart, slice.openEnd);
      },
      // Handle paste directly rather than inside transformPasted so drops
      // (whose selection still points at the drag source) are not misclassified.
      handlePaste(view, _event, slice) {
        const { $from, to } = view.state.selection;
        const inheritedMarks: Mark[] = [];
        for (let depth = 1; depth <= $from.sharedDepth(to); depth++) {
          inheritedMarks.push(...$from.node(depth).marks);
        }

        const deduped = removeInheritedScriptDuplicates(slice, inheritedMarks, view);
        if (deduped.eq(slice)) return false;

        view.dispatch(
          view.state.tr
            .replaceSelection(deduped)
            .scrollIntoView()
            .setMeta('paste', true)
            .setMeta('uiEvent', 'paste'),
        );
        return true;
      },
    },
  });
}

export function buildPlugins(schema: Schema, options?: PluginOptions): Plugin[] {
  const plugins: Plugin[] = [
    createInlineContainerClipboardPlugin(),
    buildInputRules(schema),
    keymap(buildKeymap(schema)),
    keymap(baseKeymap),
    dropCursor(),
    gapCursor(),
    history(),
  ];

  if (options?.placeholder) {
    plugins.push(placeholderPlugin(options.placeholder));
  }

  return plugins;
}
