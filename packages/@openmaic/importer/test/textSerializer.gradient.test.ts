import { describe, it, expect } from 'vitest';
import { renderTxBodyHtml } from './helpers';

/**
 * Hosts keep only the text color of imported HTML: a gradient painted through
 * `background-clip: text` lost its background and left transparent text.
 */
const run = (stops: string, lstStyle = '') =>
  renderTxBodyHtml(
    `${lstStyle}<a:p><a:r><a:rPr sz="4800"><a:gradFill><a:gsLst>${stops}</a:gsLst><a:lin ang="5400000"/></a:gradFill></a:rPr><a:t>Title</a:t></a:r></a:p>`,
  );
const stop = (pos: number, hex: string, alpha?: number) =>
  `<a:gs pos="${pos}"><a:srgbClr val="${hex}">${alpha === undefined ? '' : `<a:alpha val="${alpha}"/>`}</a:srgbClr></a:gs>`;

describe('textSerializer · gradient text fill', () => {
  it('uses one solid color between the stops', () => {
    const html = run(stop(0, 'FF0000') + stop(100000, '0000FF'));
    expect(html).toContain('color: #800080');
    expect(html).not.toMatch(/transparent|gradient|background/);
  });

  it('weights each stop by the length it covers', () => {
    // Red up to 60%, then a run to blue: 80% red, 20% blue.
    const html = run(stop(0, 'FF0000') + stop(60000, 'FF0000') + stop(100000, '0000FF'));
    expect(html).toContain('color: #cc0033');
  });

  it('stays visible when the gradient fades out', () => {
    const html = run(stop(0, 'FF0000') + stop(100000, 'FFFFFF', 0));
    expect(html).toContain('color: #ff0000');
  });

  it('replaces an inherited noFill', () => {
    const html = run(
      stop(0, 'FF0000') + stop(100000, '0000FF'),
      '<a:lstStyle><a:lvl1pPr><a:defRPr><a:noFill/></a:defRPr></a:lvl1pPr></a:lstStyle>',
    );
    expect(html).toContain('color: #800080');
    expect(html).not.toContain('transparent');
  });
});
