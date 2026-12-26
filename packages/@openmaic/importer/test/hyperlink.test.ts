import { describe, expect, it } from 'vitest';
import { createMockImportContext } from '../src/import-pipeline/mockContext';
import { transformParsedToSlides } from '../src/import-pipeline/transformParsedToSlides';
import { resolveHyperlink } from '../src/serializer/hyperlink';
import type { RenderContext } from '../src/serializer/RenderContext';
import { renderTextBody } from '../src/serializer/textSerializer';
import { minimalCtx, parseTxBody } from './helpers';

/** The second page of a deck whose files are not numbered in page order. */
function secondOfThree(): RenderContext {
  const slides = ['slide7.xml', 'slide1.xml', 'slide3.xml'].map((name, index) => ({
    index,
    slidePath: `ppt/slides/${name}`,
    rels: new Map([
      ['page', { type: 'slide', target: 'slide3.xml' }],
      ['gone', { type: 'slide', target: 'slide9.xml' }],
      ['web', { type: 'hyperlink', target: 'https://example.com/', targetMode: 'External' }],
      ['script', { type: 'hyperlink', target: 'javascript:alert(1)', targetMode: 'External' }],
    ]),
  }));
  return minimalCtx({
    presentation: { slides } as unknown as RenderContext['presentation'],
    slide: slides[1] as unknown as RenderContext['slide'],
  });
}

const jump = (to: string) => `ppaction://hlinkshowjump?jump=${to}`;

describe('hyperlinks', () => {
  it.each([
    ['a page by its place in the deck', 'ppaction://hlinksldjump', 'page', '#slide-3'],
    ['a page that is not in the deck', 'ppaction://hlinksldjump', 'gone', undefined],
    ['the first page', jump('firstslide'), undefined, '#slide-1'],
    ['the last page', jump('lastslide'), undefined, '#slide-3'],
    ['the next page', jump('nextslide'), undefined, '#slide-3'],
    ['the previous page', jump('previousslide'), undefined, '#slide-1'],
    ['the end of the show', jump('endshow'), undefined, undefined],
    ['a web address', undefined, 'web', 'https://example.com/'],
    ['a script', undefined, 'script', undefined],
  ])('resolves %s', (_name, action, rId, expected) => {
    expect(resolveHyperlink({ action, rId }, secondOfThree())).toBe(expected);
  });

  it('keeps a page link of a run of text', () => {
    const html = renderTextBody(
      parseTxBody(
        '<a:p><a:r><a:rPr><a:hlinkClick id="page" action="ppaction://hlinksldjump"/></a:rPr><a:t>End</a:t></a:r></a:p>',
      ),
      undefined,
      secondOfThree(),
    );
    expect(html).toContain('<a href="#slide-3"');
  });

  it('names the page by the id of its slide, on elements and in texts', async () => {
    const text = (content: string, link?: string) => ({
      type: 'text',
      left: 10,
      top: 10,
      width: 200,
      height: 40,
      name: '',
      order: 1,
      rotate: 0,
      content: `<p>${content}</p>`,
      fill: { type: 'color', value: 'transparent' },
      borderWidth: 0,
      borderColor: '#000000',
      borderType: 'solid',
      borderStrokeDasharray: '0',
      isVertical: false,
      vAlign: 'up',
      ...(link ? { link } : {}),
    });
    const page = (elements: unknown[]) => ({
      fill: { type: 'color', value: '#ffffff' },
      note: '',
      layoutElements: [],
      elements,
    });
    const json = {
      size: { width: 960, height: 540 },
      themeColors: [],
      slides: [
        page([
          text('<a href="#slide-2" target="_blank">Last page</a>'),
          text('Last page', '#slide-2'),
          text('Site', 'https://example.com/'),
          text('Plain'),
        ]),
        page([]),
      ],
    };
    const { slides } = await transformParsedToSlides(
      json as unknown as Parameters<typeof transformParsedToSlides>[0],
      createMockImportContext({ viewportWidth: 1280 }),
    );
    const [inText, onElement, web, plain] = slides[0].elements;
    expect(inText).toMatchObject({
      content: expect.stringContaining(`<a href="#slide-${slides[1].id}"`),
    });
    expect(onElement.link).toEqual({ type: 'slide', target: slides[1].id });
    expect(web.link).toEqual({ type: 'web', target: 'https://example.com/' });
    expect(plain.link).toBeUndefined();
  });
});
