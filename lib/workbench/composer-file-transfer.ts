/**
 * Clipboard / drag-and-drop file extraction for the workbench composer:
 * pasted or dropped files of any type become uploads, through the same upload
 * and validation path as the attach button, and ordinary text paste is left
 * alone.
 */
interface ComposerTransferItem {
  kind: string;
  type: string;
  getAsFile: () => File | null;
  /** Chromium/WebKit/Gecko: tells a dropped folder from a file. */
  webkitGetAsEntry?: () => { isDirectory: boolean } | null;
}

export interface ComposerFileTransfer {
  files: ArrayLike<File>;
  items?: ArrayLike<ComposerTransferItem>;
  types?: ArrayLike<string> | readonly string[];
}

function pastedImageExtension(mime: string): string {
  const subtype = mime.toLowerCase().split('/', 2)[1]?.split('+', 1)[0];
  if (subtype === 'jpeg') return 'jpg';
  return subtype && /^[a-z0-9]+$/.test(subtype) ? subtype : 'png';
}

/** A screenshot on the clipboard has no name: give it one the upload can keep. */
function withPastedName(file: File, timestamp: number): File {
  if (file.name.trim()) return file;
  const name = file.type.toLowerCase().startsWith('image/')
    ? `pasted-image-${timestamp}.${pastedImageExtension(file.type)}`
    : `pasted-file-${timestamp}`;
  return new File([file], name, { type: file.type, lastModified: file.lastModified });
}

/**
 * The files a paste carries -- a screenshot, or files copied in the system's
 * file manager -- or none for a text paste. `items` is preferred: some
 * browsers list a pasted screenshot there and not in `files`.
 */
export function composerFilesFromClipboard(
  transfer: ComposerFileTransfer,
  timestamp = Date.now(),
): File[] {
  const fromItems = Array.from(transfer.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  const files = fromItems.length ? fromItems : Array.from(transfer.files);
  return files.map((file) => withPastedName(file, timestamp));
}

/** The files a drop carries, any type; a dropped folder is not a file and is skipped. */
export function composerFilesFromDrop(transfer: ComposerFileTransfer): File[] {
  const files = Array.from(transfer.files);
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file');
  // `items` and `files` list the same drop in the same order; without a
  // one-to-one match there is no telling which entry is a folder.
  if (items.length !== files.length) return files;
  return files.filter((_, index) => !items[index]?.webkitGetAsEntry?.()?.isDirectory);
}

/**
 * Whether a drag carries files at all. During `dragenter`/`dragover` the
 * browser hides the files themselves; only `types` (and the items' kinds) can
 * be read.
 */
export function composerTransferHasFiles(transfer: ComposerFileTransfer): boolean {
  return (
    Array.from(transfer.types ?? []).includes('Files') ||
    Array.from(transfer.items ?? []).some((item) => item.kind === 'file') ||
    transfer.files.length > 0
  );
}

/**
 * How many files a drag carries, as far as the browser tells during
 * `dragenter`/`dragover` (the items' kinds); 0 when it does not say.
 */
export function composerDragFileCount(transfer: ComposerFileTransfer): number {
  return Array.from(transfer.items ?? []).filter((item) => item.kind === 'file').length;
}
