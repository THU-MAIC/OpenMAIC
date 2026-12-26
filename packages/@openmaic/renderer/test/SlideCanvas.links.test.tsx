// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PPTElementLink, PPTTextElement, Slide } from '../../dsl/src';
import { SlideCanvas } from '../src/SlideCanvas';

const text = (id: string, content: string, link?: PPTElementLink): PPTTextElement => ({
  id,
  type: 'text',
  left: 0,
  top: 0,
  width: 100,
  height: 40,
  rotate: 0,
  content,
  defaultFontName: 'Arial',
  defaultColor: '#111111',
  ...(link ? { link } : {}),
});

const slide: Slide = {
  id: 'slide-1',
  viewportSize: 1000,
  viewportRatio: 0.5625,
  elements: [
    text('inline', '<p><a href="#slide-s9" target="_blank">Last</a> <i>page</i></p>'),
    text('whole', '<p>First</p>', { type: 'slide', target: 's1' }),
    text('web', '<p><a href="https://example.com/">Site</a></p>'),
    text('plain', '<p>Plain</p>'),
  ],
  theme: {
    fontName: 'Arial',
    fontColor: '#111111',
    backgroundColor: '#ffffff',
    themeColors: ['#111111'],
  },
  background: { type: 'solid', color: '#ffffff' },
};

describe('SlideCanvas links', () => {
  it('reports the link of an element and those within its text, and nothing else', () => {
    const onLinkClick = vi.fn();
    const onHostClick = vi.fn();
    const { getByText, container } = render(
      <div onClick={onHostClick}>
        <SlideCanvas slide={slide} scale={1} onLinkClick={onLinkClick} />
      </div>,
    );
    // The browser must not follow the address itself.
    expect(fireEvent.click(getByText('Last'))).toBe(false);
    fireEvent.click(getByText('First'));
    fireEvent.click(getByText('Site'));
    expect(onLinkClick.mock.calls.map(([link]) => link)).toEqual([
      { type: 'slide', target: 's9' },
      { type: 'slide', target: 's1' },
      { type: 'web', target: 'https://example.com/' },
    ]);
    // A click on a link is not also a click on the page around the slide.
    expect(onHostClick).not.toHaveBeenCalled();

    fireEvent.click(getByText('page'));
    fireEvent.click(getByText('Plain'));
    expect(onLinkClick).toHaveBeenCalledTimes(3);
    expect(onHostClick).toHaveBeenCalledTimes(2);

    const whole = container.querySelector('[role="link"]')!;
    fireEvent.keyDown(whole, { key: 'Enter' });
    expect(onLinkClick).toHaveBeenLastCalledWith({ type: 'slide', target: 's1' });
  });

  it('leaves links dead without a handler', () => {
    const { container } = render(<SlideCanvas slide={slide} scale={1} />);
    expect(container.querySelector('[role="link"], [data-links]')).toBeNull();
  });
});
