import { sandboxConflict } from '@/lib/sandbox/errors';
import { digest } from './runtime';

// The sandbox always compares the complete file. The model can have a narrower view.
export interface ObservedFile {
  text: string;
  hash: string;
  range?: { start: number; end: number };
}

export function writeBase(path: string, file: ObservedFile, protectedPaths: string[]) {
  if (!file.range) return { hash: file.hash };
  const { start, end } = file.range;
  if (protectedPaths.includes(path) || start === end) return { partial: true };
  return { partial: true, editHash: digest(JSON.stringify([path, file.hash, start, end])) };
}

/** Resolve one literal edit in exactly the text returned to the model. */
export function editObservedFile(
  file: ObservedFile,
  { oldText, newText }: { oldText: string; newText: string },
): string {
  const { start, end } = file.range ?? { start: 0, end: file.text.length };
  const visible = file.text.slice(start, end);
  const match = visible.indexOf(oldText);
  if (!oldText || match < 0 || match !== visible.lastIndexOf(oldText))
    throw sandboxConflict(
      'oldText must match exactly once in the latest read. Include surrounding text or read a narrower range.',
    );
  const at = start + match;
  return file.text.slice(0, at) + newText + file.text.slice(at + oldText.length);
}
