import { createHash, randomUUID } from 'node:crypto';

import type { Slide } from '@openmaic/dsl';
import { parseHTML } from 'linkedom/worker';

/** The importer is written for a browser; this process has no other use for a document. */
function installDocument(): void {
  const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
  // Not part of linkedom, and the importer builds the MathML of a formula in a new document.
  Object.defineProperty(document, 'implementation', {
    value: {
      createHTMLDocument: () =>
        parseHTML('<!doctype html><html><head></head><body></body></html>').document,
    },
  });
  Object.assign(globalThis, {
    document,
    DOMParser: window.DOMParser,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    location: new URL('http://localhost/'),
    // A dependency of the importer tries one out as it loads. Nothing here makes a request.
    XMLHttpRequest: class {
      open() {}
    },
  });
}

/**
 * A presentation's slides in the course format. Each picture, sound and video
 * goes to `writeMedia` once; the slides hold the reference it was given.
 */
export async function importSlides(
  input: Buffer,
  writeMedia: (media: { ref: string; mimeType: string }, bytes: Uint8Array) => void,
): Promise<Slide[]> {
  installDocument();
  // Loaded only now: it looks for the document as it loads.
  const { importPptx } = await import('@openmaic/importer');
  const refs = new Map<string, string>();
  let failure: unknown;
  const slides = await importPptx(new Uint8Array(input).buffer, {
    upload: async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const mimeType = blob.type || 'application/octet-stream';
      const key = `${mimeType} ${createHash('sha256').update(bytes).digest('hex')}`;
      let ref = refs.get(key);
      if (!ref) {
        // Not to be guessed, so no text of the file can be taken for one.
        ref = `media:${randomUUID()}`;
        try {
          writeMedia({ ref, mimeType }, bytes);
        } catch (error) {
          // The importer carries on without a file it cannot upload.
          failure ??= error;
          throw error;
        }
        refs.set(key, ref);
      }
      return ref;
    },
  });
  if (failure) throw failure;
  return slides;
}
