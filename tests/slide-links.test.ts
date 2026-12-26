import { afterEach, describe, expect, it, vi } from 'vitest';
import { followSlideLink } from '@/lib/slide-links';

type Scenes = Parameters<typeof followSlideLink>[1];

const scenes = [
  { content: { type: 'quiz', questions: [] } },
  { content: { type: 'slide', canvas: { id: 'a' } } },
  { content: { type: 'slide', canvas: { id: 'b' } } },
] as unknown as Scenes;

describe('followSlideLink', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('goes to the page whose slide is named, and nowhere for one that is gone', () => {
    const goTo = vi.fn();
    followSlideLink({ type: 'slide', target: 'b' }, scenes, goTo);
    followSlideLink({ type: 'slide', target: 'gone' }, scenes, goTo);
    expect(goTo.mock.calls).toEqual([[2]]);
  });

  it('opens web addresses only, in a new tab', () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    const goTo = vi.fn();
    followSlideLink({ type: 'web', target: 'https://example.com/' }, scenes, goTo);
    followSlideLink({ type: 'web', target: 'javascript:alert(1)' }, scenes, goTo);
    followSlideLink({ type: 'web', target: '/api/logout' }, scenes, goTo);
    expect(open.mock.calls).toEqual([['https://example.com/', '_blank', 'noopener,noreferrer']]);
    expect(goTo).not.toHaveBeenCalled();
  });
});
