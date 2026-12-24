/**
 * Document images for owner extraction: how a provider's references are
 * rewritten to keys, how keys resolve to a source's own derivatives, and that
 * MinerU's parser keeps the file each image is named by.
 */
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromMarkdown } from 'mdast-util-from-markdown';

import type { DocumentArtifact, DocumentExtractorProvider } from '@/lib/document/types';
import { textDocumentExtractorProvider } from '@/lib/document/extractors/text';
import { parsedPdfToDocumentArtifact } from '@/lib/document/pdf-compat';
import { MINERU_IMAGE_MIMES } from '@/lib/document/mime';
import { extractMinerUResult } from '@/lib/pdf/mineru-parser';
import * as providerResultFetch from '@/lib/server/provider-result-fetch';
import {
  imagePathIndex,
  ownerDocumentOutcome,
} from '@/lib/server/material-extraction/document-images';
import { resolveDerivativeRefs, rewriteImageReferences } from '../helpers/document-image-sync';

const index = imagePathIndex([
  { key: 'img-1', path: 'fig 1.jpg' },
  { key: 'img-2', path: 'fig-2.png' },
  { key: 'img-3', path: 'cell(1).png' },
]);

describe('rewriteImageReferences', () => {
  it('rewrites only the src attribute, outside quoted values and data-src', () => {
    expect(
      rewriteImageReferences('<img alt="images/fig-2.png" src="images/fig-2.png">', index),
    ).toBe('<img alt="images/fig-2.png" src="openmaic-derivative:img-2">');
    expect(
      rewriteImageReferences('<img data-src="images/missing.png" src="images/fig-2.png">', index),
    ).toBe('<img data-src="images/missing.png" src="openmaic-derivative:img-2">');
    const quoted = `<img alt="src='images/missing.png'" src='images/fig-2.png'>`;
    expect(rewriteImageReferences(quoted, index)).toBe(
      `<img alt="src='images/missing.png'" src='openmaic-derivative:img-2'>`,
    );
    expect(rewriteImageReferences('<img data-src="images/fig-2.png">', index)).toBe(
      '<img data-src="images/fig-2.png">',
    );
  });

  it('keeps missing-image alt text from becoming a link', () => {
    for (const input of [
      '![fig](images/missing.png)(Figure1)',
      String.raw`![a\](https://example.com)](images/missing.png)`,
      '![fig][gone](Figure1)\n\n[gone]: images/missing.png',
    ]) {
      const out = rewriteImageReferences(input, index);
      const paragraph = fromMarkdown(out).children[0];
      expect(paragraph?.type).toBe('paragraph');
      if (paragraph?.type === 'paragraph') {
        expect(paragraph.children.every((node) => node.type === 'text')).toBe(true);
      }
    }
  });

  it('preserves offsets and surrounding text when markdown starts with a BOM', () => {
    expect(rewriteImageReferences('\uFEFFhello ![a](images/fig-2.png) end', index)).toBe(
      '\uFEFFhello ![a](openmaic-derivative:img-2) end',
    );
  });

  it('names kept images by key, whatever form the reference takes', () => {
    expect(rewriteImageReferences('![a](images/fig%201.jpg)', index)).toBe(
      '![a](openmaic-derivative:img-1)',
    );
    // Rewriting the destination preserves the image's title.
    expect(rewriteImageReferences('![a](<./images/fig 1.jpg> "Figure 1")', index)).toBe(
      '![a](openmaic-derivative:img-1 "Figure 1")',
    );
    // Balanced parentheses belong to the destination.
    expect(rewriteImageReferences('![cell](images/cell(1).png)', index)).toBe(
      '![cell](openmaic-derivative:img-3)',
    );
    // Matched by its unique file name when the folder differs.
    expect(rewriteImageReferences('![](assets/fig-2.png)', index)).toBe(
      '![](openmaic-derivative:img-2)',
    );
    expect(
      rewriteImageReferences(
        '<table><tr><td><img alt="x" src="images/fig-2.png"></td></tr></table>',
        index,
      ),
    ).toBe('<table><tr><td><img alt="x" src="openmaic-derivative:img-2"></td></tr></table>');
  });

  it('writes reference images inline and drops a definition only images used', () => {
    const text = ['![cell][fig]', '', 'and ![again][fig]', '', '[fig]: images/fig-2.png'].join(
      '\n',
    );
    const rewritten = rewriteImageReferences(text, index);
    expect(rewritten).toContain('![cell](openmaic-derivative:img-2)');
    expect(rewritten).toContain('![again](openmaic-derivative:img-2)');
    expect(rewritten).not.toContain('images/fig-2.png');
  });

  it('turns references to files nothing keeps into alt text', () => {
    expect(rewriteImageReferences('see ![a cell](images/other.jpg) here', index)).toBe(
      String.raw`see \[image: a cell\] here`,
    );
    expect(rewriteImageReferences('![](images/other.jpg)', index)).toBe(String.raw`\[image\]`);
    expect(rewriteImageReferences('<img src="images/other.jpg">', index)).toBe(
      String.raw`\[image\]`,
    );
    expect(rewriteImageReferences('![x][gone]\n\n[gone]: images/gone.png', index)).toBe(
      String.raw`\[image: x\]` + '\n\n',
    );
  });

  it('leaves code, escaped text and non-provider references as written', () => {
    const text = [
      '```md',
      '![x](images/fig-2.png)',
      '```',
      '',
      'inline `![x](images/fig-2.png)` code',
      '',
      '\\![x](images/fig-2.png)',
      '',
      '![r](https://example.com/a.png) ![d](data:image/png;base64,AAAA) ![abs](/static/a.png)',
      '',
      '<img src="https://example.com/b.png">',
    ].join('\n');
    expect(rewriteImageReferences(text, index)).toBe(text);
  });
});

describe('imagePathIndex', () => {
  it('prefers all real paths over aliases, regardless of image order', () => {
    const images = [
      { key: 'img-1', path: 'x.jpg' },
      { key: 'img-2', path: 'images/x.jpg' },
    ];
    for (const ordered of [images, [...images].reverse()]) {
      expect(rewriteImageReferences('![b](images/x.jpg)', imagePathIndex(ordered))).toBe(
        '![b](openmaic-derivative:img-2)',
      );
    }
  });

  it('prefers a full path over another image’s file name', () => {
    const two = imagePathIndex([
      { key: 'img-1', path: 'other/fig.png' },
      { key: 'img-2', path: 'fig.png' },
    ]);
    expect(rewriteImageReferences('![](other/fig.png) ![](images/fig.png)', two)).toBe(
      '![](openmaic-derivative:img-1) ![](openmaic-derivative:img-2)',
    );
    // An ambiguous file name alone matches neither.
    expect(rewriteImageReferences('![](elsewhere/fig.png)', two)).toBe(String.raw`\[image\]`);
  });

  it('matches a kept image by the URL it was downloaded from, and no other URL', () => {
    const linked = imagePathIndex([
      { key: 'img-1', path: 'a.jpg', url: 'https://files.example.com/media/a' },
      { key: 'img-2', path: 'https://files.example.com/media/b' },
    ]);
    expect(
      rewriteImageReferences(
        '![](https://files.example.com/media/a) <img src="https://files.example.com/media/b"> ' +
          '![](images/a.jpg) ![](https://example.com/a.jpg)',
        linked,
      ),
    ).toBe(
      '![](openmaic-derivative:img-1) <img src="openmaic-derivative:img-2"> ' +
        '![](openmaic-derivative:img-1) ![](https://example.com/a.jpg)',
    );
  });
});

describe('ownerDocumentOutcome', () => {
  const provider = { id: 'test-doc', version: '1' } as unknown as DocumentExtractorProvider;
  const artifact = (type: 'text' | 'markdown'): DocumentArtifact => ({
    metadata: {},
    blocks: [{ id: 'b', type, text: 'Literal: ![x](images/a.png)' }],
    assets: [],
  });

  it('preserves uploaded markdown instead of treating its paths as provider files', async () => {
    const text = 'See ![arch](./arch.png) and ![logo][l]\n\n[l]: assets/logo.png';
    const buffer = Buffer.from(text);
    const extracted = await textDocumentExtractorProvider.extract({
      buffer,
      mimeType: 'text/markdown',
      fileName: 'notes.md',
      fileSize: buffer.length,
      config: { providerId: 'plain-text' },
    });
    expect((await ownerDocumentOutcome(extracted, textDocumentExtractorProvider)).text).toBe(text);
  });

  it('never rewrites a plain-text block', async () => {
    expect((await ownerDocumentOutcome(artifact('text'), provider)).text).toBe(
      'Literal: ![x](images/a.png)',
    );
  });

  it('rewrites a markdown block', async () => {
    expect((await ownerDocumentOutcome(artifact('markdown'), provider)).text).toBe(
      String.raw`Literal: \[image: x\]`,
    );
  });

  it('reads no text from a picture answered with only a reference to itself', async () => {
    const png = await sharp({
      create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
    })
      .png()
      .toBuffer();
    const read = (mimeType: string, text: string, images: Record<string, string> = {}) => {
      const answered = parsedPdfToDocumentArtifact(
        extractMinerUResult({ md_content: text, images }),
        { buffer: Buffer.alloc(0), mimeType, config: { providerId: 'mineru' } },
      );
      return ownerDocumentOutcome(answered, provider);
    };
    const reference = '![](images/a.png)';
    const images = { 'a.png': `data:image/png;base64,${png.toString('base64')}` };

    const photo = await read('image/jpeg', `\n${reference}\n\n${reference} \n`, images);
    expect(photo).toMatchObject({ text: '', imageRefs: [], stats: { chars: 0, imageCount: 1 } });
    // A picture the service names but does not send leaves no `[image]` behind either.
    expect((await read('image/jpeg', reference)).text).toBe('');

    // Text beside the reference, a caption in it, and any document stay as they were.
    expect((await read('image/png', `Fig. 1\n\n${reference}`, images)).text).toBe(
      'Fig. 1\n\n![](openmaic-derivative:img-1)',
    );
    expect((await read('image/png', '![Fig. 1](images/a.png)', images)).text).toBe(
      '![Fig. 1](openmaic-derivative:img-1)',
    );
    expect((await read('application/pdf', reference, images)).text).toBe(
      '![](openmaic-derivative:img-1)',
    );
  });

  describe('images a MinerU gateway answers as URLs', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const linked = (images: Record<string, string>) =>
      parsedPdfToDocumentArtifact(
        extractMinerUResult({
          md_content: Object.keys(images)
            .map((file) => `![](images/${file})`)
            .join('\n\n'),
          images,
        }),
        { buffer: Buffer.alloc(0), mimeType: 'application/pdf', config: { providerId: 'mineru' } },
      );

    it('keeps the downloaded images as derivatives, and drops one it cannot download', async () => {
      const png = await sharp({
        create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
      })
        .png()
        .toBuffer();
      const fetchResult = vi
        .spyOn(providerResultFetch, 'fetchProviderResultUrl')
        .mockImplementation(async (url) =>
          url.endsWith('/gone')
            ? new Response('gone', { status: 404 })
            : new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } }),
        );

      const outcome = await ownerDocumentOutcome(
        linked({
          'a.jpg': 'https://files.example.com/media/a',
          'b.jpg': 'https://files.example.com/media/gone',
        }),
        provider,
      );

      expect(fetchResult.mock.calls.map(([url]) => url)).toEqual([
        'https://files.example.com/media/a',
        'https://files.example.com/media/gone',
      ]);
      expect(outcome.images).toEqual([
        expect.objectContaining({ key: 'img-1', mimeType: 'image/webp' }),
      ]);
      const kept = await sharp(Buffer.from(outcome.images[0]!.data, 'base64')).metadata();
      expect(kept).toMatchObject({ format: 'webp', width: 4, height: 2 });
      expect(outcome.text).toBe(
        String.raw`![](openmaic-derivative:img-1)` + '\n\n' + String.raw`\[image\]`,
      );
      expect(outcome.stats.diagnostics).toEqual([
        '1 document image(s) not kept (limit 300, or unreadable)',
        '1 document image(s) could not be downloaded',
      ]);
      expect(outcome.imagesNotDownloaded).toBe(1);
    });

    it('downloads and keeps more than a hundred images of one document', async () => {
      const png = await sharp({
        create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
      })
        .png()
        .toBuffer();
      vi.spyOn(providerResultFetch, 'fetchProviderResultUrl').mockImplementation(
        async () => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } }),
      );
      const images = Object.fromEntries(
        Array.from({ length: 150 }, (_, i) => [
          `f${i}.jpg`,
          `https://files.example.com/media/${i}`,
        ]),
      );

      const outcome = await ownerDocumentOutcome(linked(images), provider);

      expect(outcome.images).toHaveLength(150);
      expect(outcome.stats.diagnostics ?? []).toEqual([]);
    });

    it('does not count as not downloaded what would be left out again', async () => {
      const png = await sharp({
        create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
      })
        .png()
        .toBuffer();
      vi.spyOn(providerResultFetch, 'fetchProviderResultUrl').mockImplementation(async (url) => {
        if (url.endsWith('/huge')) {
          return new Response(new Uint8Array(8), {
            headers: { 'content-type': 'image/png', 'content-length': String(1024 ** 3) },
          });
        }
        return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
      });

      const outcome = await ownerDocumentOutcome(
        linked({
          'a.jpg': 'https://files.example.com/media/a',
          'c.jpg': 'https://files.example.com/media/huge',
        }),
        provider,
      );

      expect(outcome.images).toHaveLength(1);
      // Too large: the same answer drops it again, so the result stays cacheable.
      expect(outcome.imagesNotDownloaded).toBeUndefined();
      expect(outcome.stats.diagnostics).toEqual([
        '1 document image(s) not kept (limit 300, or unreadable)',
      ]);
    });

    it('counts a response that is not an image as not downloaded', async () => {
      const png = await sharp({
        create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
      })
        .png()
        .toBuffer();
      vi.spyOn(providerResultFetch, 'fetchProviderResultUrl').mockImplementation(async (url) =>
        url.endsWith('/login')
          ? new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } })
          : new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } }),
      );

      const outcome = await ownerDocumentOutcome(
        linked({
          'a.jpg': 'https://files.example.com/media/a',
          'b.jpg': 'https://files.example.com/media/login',
        }),
        provider,
      );

      expect(outcome.images).toHaveLength(1);
      // A sign-in, firewall or rate-limit page may pass: the result is not cached.
      expect(outcome.imagesNotDownloaded).toBe(1);
    });

    it('rewrites the references that name an image by its URL', async () => {
      const png = await sharp({
        create: { width: 4, height: 2, channels: 3, background: { r: 0, g: 128, b: 255 } },
      })
        .png()
        .toBuffer();
      vi.spyOn(providerResultFetch, 'fetchProviderResultUrl').mockImplementation(
        async () => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } }),
      );
      const a = 'https://files.example.com/shares/media/a';
      const b = 'https://files.example.com/shares/media/b';
      const artifact = parsedPdfToDocumentArtifact(
        extractMinerUResult({
          md_content: `![](${a})\n\n<img src="${b}">\n\n![](https://example.com/logo.png)`,
          images: { 'a.jpg': a, [b]: b },
        }),
        { buffer: Buffer.alloc(0), mimeType: 'application/pdf', config: { providerId: 'mineru' } },
      );

      const outcome = await ownerDocumentOutcome(artifact, provider);

      expect(outcome.images.map((image) => image.key)).toEqual(['img-1', 'img-2']);
      expect(outcome.text).toBe(
        '![](openmaic-derivative:img-1)\n\n<img src="openmaic-derivative:img-2">\n\n' +
          '![](https://example.com/logo.png)',
      );
      expect(outcome.imageRefs?.map((ref) => ref.key)).toEqual(['img-1', 'img-2']);
    });
  });
});

describe('resolveDerivativeRefs', () => {
  it('resolves each key to the derivative of the result being read', () => {
    const text = '![a](openmaic-derivative:img-1) <img src="openmaic-derivative:img-2">';
    expect(
      resolveDerivativeRefs(text, [
        { id: 'd-1', key: 'img-1' },
        { id: 'd-2', key: 'img-2' },
      ]),
    ).toBe('![a](material:d-1) <img src="material:d-2">');
  });

  it('leaves text without keys, and keys the result lacks, unchanged', () => {
    expect(resolveDerivativeRefs('plain', [{ id: 'd-1', key: 'img-1' }])).toBe('plain');
    expect(resolveDerivativeRefs('![](openmaic-derivative:img-9)', [{ id: 'd-1' }])).toBe(
      '![](openmaic-derivative:img-9)',
    );
  });
});

describe('MinerU parser', () => {
  const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]).toString(
    'base64',
  );
  const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString('base64');

  it('keeps an image a gateway answers as a URL, and wraps only bare base64', () => {
    const url = 'https://files.example.com/media/abc';
    const parsed = extractMinerUResult({
      md_content: '',
      images: { 'abc.jpg': url, 'def.jpg': JPEG_BASE64, 'ghi.jpg': 'data:image/jpeg;base64,BBBB' },
    });
    expect(parsed.images).toEqual([
      url,
      `data:image/jpeg;base64,${JPEG_BASE64}`,
      'data:image/jpeg;base64,BBBB',
    ]);
    expect(parsed.metadata?.pdfImages?.[0]).toMatchObject({ src: url, path: 'abc.jpg' });
  });

  it('wraps base64 of an image only (a path is kept as is, to be dropped)', () => {
    // Paths made only of base64 characters, a dot-free name among them.
    const paths = ['/files/p1.jpg', '//cdn.example.com/p2.jpg', '/file_parse/abc', 'images/foo'];
    const parsed = extractMinerUResult({
      md_content: '',
      images: Object.fromEntries(paths.map((path, index) => [`p${index}.jpg`, path])),
    });
    expect(parsed.images).toEqual(paths);
  });

  const bytes = (...values: number[]) => Buffer.from([...values, 0, 0, 0, 0]).toString('base64');

  // Every type MinerU accepts as an input image may come back as an extracted one.
  const SIGNED: Array<[string, string, string]> = [
    ['PNG', 'image/png', PNG_BASE64],
    ['JPEG', 'image/jpeg', JPEG_BASE64],
    ['GIF', 'image/gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1').toString('base64')],
    [
      'WebP',
      'image/webp',
      Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1').toString('base64'),
    ],
    ['BMP', 'image/bmp', Buffer.from('BM\x46\x00\x00\x00', 'latin1').toString('base64')],
    ['little-endian TIFF', 'image/tiff', bytes(0x49, 0x49, 0x2a, 0x00)],
    ['big-endian TIFF', 'image/tiff', bytes(0x4d, 0x4d, 0x00, 0x2a)],
    [
      'boxed JPEG 2000',
      'image/jp2',
      bytes(0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a),
    ],
    ['JPEG 2000 codestream', 'image/jp2', bytes(0xff, 0x4f, 0xff, 0x51)],
  ];

  it.each(SIGNED)('wraps bare base64 of a %s image as %s', (_, mimeType, base64) => {
    expect(extractMinerUResult({ md_content: '', images: { 'a.jpg': base64 } }).images).toEqual([
      `data:${mimeType};base64,${base64}`,
    ]);
  });

  it('covers every image type MinerU accepts', () => {
    const covered = new Set(SIGNED.map(([, mimeType]) => mimeType));
    expect(MINERU_IMAGE_MIMES.filter((mime) => !covered.has(mime))).toEqual([]);
  });

  it('does not take a JPEG 2000 box of another kind for an image', () => {
    // A box of the same length that is not the JPEG 2000 signature.
    const other = bytes(0x00, 0x00, 0x00, 0x0c, 0x66, 0x74, 0x79, 0x70, 0x0d, 0x0a, 0x87, 0x0a);
    expect(extractMinerUResult({ md_content: '', images: { 'a.jpg': other } }).images).toEqual([
      other,
    ]);
  });

  it('finds the metadata of an image content_list names by its URL', () => {
    const url = 'https://files.example.com/media/abc';
    const parsed = extractMinerUResult({
      md_content: '',
      images: { 'abc.jpg': url },
      content_list: [
        {
          type: 'image',
          img_path: url,
          page_idx: 2,
          bbox: [100, 200, 400, 500],
          image_caption: ['Figure 1'],
        },
      ],
    });
    expect(parsed.metadata?.pdfImages?.[0]).toMatchObject({
      pageNumber: 3,
      description: 'Figure 1',
      width: 300,
      height: 300,
    });
  });

  it('records the file the markdown names each image by', () => {
    const parsed = extractMinerUResult({
      md_content: '![](images/abc.jpg)',
      images: { 'abc.jpg': 'AAAA' },
      content_list: [{ type: 'image', img_path: 'images/abc.jpg', page_idx: 1 }],
    });
    expect(parsed.metadata?.pdfImages).toEqual([
      expect.objectContaining({ id: 'img_1', path: 'abc.jpg', pageNumber: 2 }),
    ]);
  });

  it('keeps page, size and caption for chart, table and equation crops', () => {
    const parsed = extractMinerUResult({
      md_content: '![](images/fig.jpg)\n\n![](images/chart.jpg)',
      images: { 'fig.jpg': 'AAAA', 'chart.jpg': 'DDDD', 'tab.jpg': 'BBBB', 'eq.jpg': 'CCCC' },
      content_list: [
        {
          type: 'image',
          img_path: 'images/fig.jpg',
          page_idx: 0,
          bbox: [10, 20, 110, 220],
          image_caption: ['Figure 1: Overview'],
        },
        {
          type: 'chart',
          img_path: 'images/chart.jpg',
          page_idx: 1,
          bbox: [0, 0, 200, 100],
          chart_caption: ['Figure 2: Trend'],
        },
        {
          type: 'table',
          img_path: 'images/tab.jpg',
          page_idx: 3,
          bbox: [50, 100, 450, 300],
          table_caption: ['Table 2: Results'],
          table_footnote: ['* p < 0.05'],
        },
        {
          // MinerU recognized only the number: the crop is all there is.
          type: 'equation',
          img_path: 'images/eq.jpg',
          page_idx: 5,
          bbox: [100, 400, 400, 460],
          text: '$$\n\\tag{2.7}\n$$',
        },
      ],
    });
    const byPath = Object.fromEntries(
      (parsed.metadata?.pdfImages ?? []).map((img) => [img.path, img]),
    );
    expect(byPath['fig.jpg']).toMatchObject({
      pageNumber: 1,
      description: 'Figure 1: Overview',
      width: 100,
      height: 200,
    });
    expect(byPath['chart.jpg']).toMatchObject({
      pageNumber: 2,
      description: 'Figure 2: Trend',
      width: 200,
      height: 100,
    });
    expect(byPath['tab.jpg']).toMatchObject({
      pageNumber: 4,
      description: 'Table 2: Results',
      width: 400,
      height: 200,
    });
    expect(byPath['eq.jpg']).toMatchObject({ pageNumber: 6, width: 300, height: 60 });
    expect(byPath['eq.jpg'].description).toBeUndefined();
  });

  it('leaves out the crop of an equation whose LaTeX is in the text, unless the text names it', () => {
    const latex = '$$\nE = m c ^ { 2 } \\tag{1.1}\n$$';
    const parsed = extractMinerUResult({
      md_content: `${latex}\n\n$$\\int_0^1 x \\, dx$$\n\n![](images/named.jpg)\n\n<img src="images/html.jpg">\n\n![eq][r]\n\n[r]: images/ref.jpg`,
      images: {
        'eq.jpg': 'AAAA',
        'named.jpg': 'BBBB',
        'html.jpg': 'DDDD',
        'ref.jpg': 'EEEE',
        'number.jpg': 'CCCC',
        'linked.jpg': 'https://files.example.com/media/eq',
      },
      content_list: [
        { type: 'equation', img_path: 'images/eq.jpg', page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/named.jpg', page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/html.jpg', page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/ref.jpg', page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/number.jpg', page_idx: 1, text: '(1.2)' },
        {
          type: 'equation',
          img_path: 'https://files.example.com/media/eq',
          page_idx: 1,
          text: '$$\\int_0^1 x \\, dx$$',
        },
      ],
    });
    expect(parsed.metadata?.pdfImages?.map((image) => image.path)).toEqual([
      'named.jpg',
      'html.jpg',
      'ref.jpg',
      'number.jpg',
    ]);
    expect(parsed.images).toEqual(
      ['BBBB', 'DDDD', 'EEEE', 'CCCC'].map((data) => expect.stringContaining(data)),
    );
    expect(Object.keys(parsed.metadata?.imageMapping ?? {})).toHaveLength(4);
  });

  it('keeps an equation crop the text names by a query URL or a ./ path', () => {
    const latex = '$$x^2 + y^2 = 1$$';
    const url = 'https://files.example.com/media/eq?sig=abc&t=1';
    const parsed = extractMinerUResult({
      md_content: `${latex}\n\n![](${url})\n\n<img src=./images/dot.jpg>`,
      images: { 'q.jpg': url, 'dot.jpg': 'AAAA' },
      content_list: [
        { type: 'equation', img_path: url, page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/dot.jpg', page_idx: 0, text: latex },
      ],
    });
    expect(parsed.metadata?.pdfImages?.map((image) => image.path)).toEqual(['q.jpg', 'dot.jpg']);
  });

  it('keeps an equation crop the text names with parentheses or by its unique file name', () => {
    const latex = '$$x^2 + y^2 = 1$$';
    const parsed = extractMinerUResult({
      md_content: `${latex}\n\n![](./images/eq(1).jpg)\n\n![](./eq.jpg)`,
      images: { 'eq(1).jpg': 'AAAA', 'images/eq.jpg': 'BBBB' },
      content_list: [
        { type: 'equation', img_path: 'images/eq(1).jpg', page_idx: 0, text: latex },
        { type: 'equation', img_path: 'images/eq.jpg', page_idx: 0, text: latex },
      ],
    });
    expect(parsed.metadata?.pdfImages?.map((image) => image.path)).toEqual([
      'eq(1).jpg',
      'images/eq.jpg',
    ]);
  });

  it.each([
    '$$(2.7a)$$',
    '$$\\left(2.7\\right)$$',
    '$$\\qquad (A.3)$$',
    '$$\\mathrm{(2.7)}$$',
    '$$\\text{(2.7)}$$',
    '$$\\tag{A}$$',
    '$$\\tag*{(B)}$$',
    '2',
  ])('keeps the crop of an equation recognized as its number only: %s', (text) => {
    const parsed = extractMinerUResult({
      md_content: text,
      images: { 'eq.jpg': 'AAAA' },
      content_list: [{ type: 'equation', img_path: 'images/eq.jpg', page_idx: 0, text }],
    });
    expect(parsed.images).toHaveLength(1);
  });

  it('keeps an equation crop whose LaTeX the text does not hold', () => {
    const parsed = extractMinerUResult({
      md_content: '(2.7)',
      images: { 'eq.jpg': 'AAAA' },
      content_list: [
        { type: 'equation', img_path: 'images/eq.jpg', page_idx: 0, text: '$$E=mc^2$$' },
      ],
    });
    expect(parsed.images).toHaveLength(1);
  });

  it('keeps an equation crop the text names URL-encoded', () => {
    const latex = '$$x^2 + y^2 = 1$$';
    const parsed = extractMinerUResult({
      md_content: `${latex}\n\n![fig](images/my%20eq.jpg)`,
      images: { 'images/my eq.jpg': 'AAAA' },
      content_list: [{ type: 'equation', img_path: 'images/my eq.jpg', page_idx: 0, text: latex }],
    });
    expect(parsed.images).toHaveLength(1);
  });

  it('keeps an image whose name a figure and an equation share', () => {
    const parsed = extractMinerUResult({
      md_content: '$$E = mc^2$$',
      images: { 'eq.jpg': 'AAAA' },
      content_list: [
        { type: 'image', img_path: 'images/eq.jpg', page_idx: 0 },
        { type: 'equation', img_path: 'else/eq.jpg', page_idx: 0, text: '$$E = mc^2$$' },
      ],
    });
    expect(parsed.images).toHaveLength(1);
  });

  it('keeps every image when there is no content_list to tell equations apart', () => {
    const parsed = extractMinerUResult({
      md_content: '$$E = mc^2$$',
      images: { 'eq.jpg': 'AAAA' },
    });
    expect(parsed.images).toHaveLength(1);
  });
});
