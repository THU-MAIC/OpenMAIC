import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SLIDE_FONT_FILES, slideFontFiles } from '@/lib/video-export-app/slide-fonts';

it('names every file the renderer declares a slide font over', () => {
  const declared = ['fonts.css', 'picker-fonts.css'].flatMap((name) =>
    [
      ...readFileSync(`packages/@openmaic/renderer/${name}`, 'utf8').matchAll(
        /font-family: '([^']+)';[^}]*url\('([^']+)'\)/g,
      ),
    ].map(([, family, url]) => [family, url]),
  );
  expect(SLIDE_FONT_FILES).toEqual(Object.fromEntries(declared));
});

it('packs a file once and only when a slide names its font', () => {
  expect(
    slideFontFiles([
      { theme: { fontName: 'Inter' }, html: `<p style='font-family: "lxgw wenkai"'>a</p>` },
      { defaultFontName: 'LXGWWenKai', cell: { fontname: 'Noto Serif SC' } },
    ]),
  ).toEqual([SLIDE_FONT_FILES.LXGWWenKai, SLIDE_FONT_FILES.SourceHanSerif]);
  expect(slideFontFiles([{ theme: { fontName: 'Microsoft YaHei' } }])).toEqual([]);
});
