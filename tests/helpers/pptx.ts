import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';

/** A raster image no browser needs to decode here: a type by its name, and bytes to tell it by. */
export const picture = (byte: number, size = 64) => Buffer.alloc(size, byte);

const dataUrl = (type: string, bytes: Buffer) => `${type};base64,${bytes.toString('base64')}`;

/**
 * Three slides over one background picture. The first has a picture, the
 * second a shape filled with one, and the third an SVG file and a video.
 */
export async function pptxWithMedia(background = picture(5)): Promise<Buffer> {
  const deck = new PptxGenJS();
  const position = { x: 1, y: 1, w: 3, h: 2 };
  const slides = ['One', 'Two', 'Three'].map((title) => {
    const slide = deck.addSlide();
    slide.addText(title, { x: 0.5, y: 0.2, w: 8, h: 0.5 });
    return slide;
  });
  slides[0]!.addImage({ data: dataUrl('image/png', picture(1)), ...position });
  slides[1]!.addImage({ data: dataUrl('image/png', picture(2)), ...position });
  slides[1]!.addShape('rect', { ...position, fill: { color: 'FF0000' } });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
  slides[2]!.addImage({ data: dataUrl('image/svg+xml', svg), ...position });
  slides[2]!.addMedia({
    type: 'video',
    data: dataUrl('video/mp4', picture(3)),
    cover: `data:${dataUrl('image/png', picture(4))}`,
    ...position,
  });
  const zip = await JSZip.loadAsync((await deck.write({ outputType: 'nodebuffer' })) as Buffer);

  zip.file('ppt/media/background.png', background);
  for (const number of [1, 2, 3]) {
    const relationships = `ppt/slides/_rels/slide${number}.xml.rels`;
    const rels = await zip.file(relationships)!.async('string');
    zip.file(
      relationships,
      // PowerPoint keeps a PNG copy beside an SVG file; name the SVG file itself.
      rels
        .replace('image-3-1.png', 'image-3-2.svg')
        .replace(
          '</Relationships>',
          '<Relationship Id="rIdBackground" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/background.png"/></Relationships>',
        ),
    );
    const path = `ppt/slides/slide${number}.xml`;
    const xml = await zip.file(path)!.async('string');
    zip.file(
      path,
      xml
        .replace(/<p:bg>[\s\S]*?<\/p:bg>/, '')
        .replace(
          /(<p:cSld[^>]*>)/,
          '$1<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rIdBackground"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>',
        )
        .replace(
          /<a:solidFill><a:srgbClr val="FF0000"\s*(?:\/>|><\/a:srgbClr>)<\/a:solidFill>/,
          '<a:blipFill><a:blip r:embed="rIdBackground"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>',
        ),
    );
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** One slide per picture, each a plain bitmap that is small only while it is packed. */
export async function pptxWithBitmaps(count: number, bytes: number): Promise<Buffer> {
  const deck = new PptxGenJS();
  for (let index = 0; index < count; index++) {
    const data = dataUrl('image/bmp', picture(index + 1));
    deck.addSlide().addImage({ data, x: 1, y: 1, w: 3, h: 2 });
  }
  const zip = await JSZip.loadAsync((await deck.write({ outputType: 'nodebuffer' })) as Buffer);
  Object.keys(zip.files)
    .filter((name) => /^ppt\/media\/.+/.test(name))
    .forEach((name, index) => zip.file(name, picture(index + 1, bytes)));
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 1 },
  });
}
