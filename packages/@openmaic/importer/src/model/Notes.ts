import { resolveRelTarget } from '../parser/RelParser';
import { parseXml } from '../parser/XmlParser';
import type { PptxFiles } from '../parser/ZipParser';
import type { SlideData } from './Slide';

/** Read the notes body linked to this slide, excluding slide-number and other placeholders. */
export function readSlideNoteParagraphs(slide: SlideData, files: PptxFiles): string[] {
  for (const entry of slide.rels.values()) {
    if (!entry.type.endsWith('/notesSlide') || entry.targetMode === 'External') continue;
    const basePath = slide.slidePath.slice(0, slide.slidePath.lastIndexOf('/'));
    const notesXml = files.notesSlides.get(resolveRelTarget(basePath, entry.target));
    if (!notesXml) continue;
    const content = parseXml(notesXml).child('cSld');
    if (!content.exists()) continue;
    return content
      .child('spTree')
      .children('sp')
      .filter((shape) => shape.child('nvSpPr').child('nvPr').child('ph').attr('type') === 'body')
      .flatMap((shape) => shape.child('txBody').children('p'))
      .map((paragraph) =>
        paragraph
          .children('r')
          .map((run) => run.child('t').text())
          .join(''),
      );
  }
  return [];
}
