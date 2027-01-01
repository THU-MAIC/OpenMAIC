// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PPTAudioElement } from '@openmaic/dsl';
import { BaseAudioElement } from '../../../src/elements/audio/BaseAudioElement';

const audio: PPTAudioElement = {
  id: 'audio-1',
  type: 'audio',
  left: 40,
  top: 80,
  width: 48,
  height: 48,
  rotate: 0,
  fixedRatio: true,
  color: '#7c3aed',
  loop: false,
  autoplay: false,
  src: 'https://cdn.example.com/lesson-intro.mp3',
};

// jsdom plays nothing: stand in for the events a browser sends.
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    fireEvent.play(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    fireEvent.pause(this);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const isPressed = (name: string) =>
  screen.getByRole('button', { name }).getAttribute('aria-pressed');

describe('BaseAudioElement preview control', () => {
  it('switches from the speaker to a pause control while previewing', () => {
    render(<BaseAudioElement elementInfo={audio} />);

    fireEvent.click(screen.getByRole('button', { name: 'Play audio' }));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    expect(isPressed('Pause audio')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Pause audio' }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
    expect(isPressed('Play audio')).toBe('false');
  });

  it('goes on after a pause, and starts another sound from its beginning', () => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'src', 'set');
    const { rerender } = render(<BaseAudioElement elementInfo={audio} />);
    const toggle = () => fireEvent.click(screen.getByRole('button'));

    toggle();
    toggle();
    toggle();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    expect(load.mock.calls).toEqual([[audio.src]]);

    const other = 'https://cdn.example.com/other.mp3';
    rerender(<BaseAudioElement elementInfo={{ ...audio, src: other }} />);
    expect(isPressed('Play audio')).toBe('false');
    toggle();
    expect(load.mock.calls).toEqual([[audio.src], [other]]);
  });

  it('can be paused by the page it is on, and the button follows', () => {
    const { container } = render(<BaseAudioElement elementInfo={audio} />);
    fireEvent.click(screen.getByRole('button', { name: 'Play audio' }));

    const element = container.querySelector('audio')!;
    expect(element.src).toBe(audio.src);
    act(() => element.pause());
    expect(isPressed('Play audio')).toBe('false');
  });

  it('stops when the slide goes away', () => {
    const { unmount } = render(<BaseAudioElement elementInfo={audio} />);
    fireEvent.click(screen.getByRole('button', { name: 'Play audio' }));
    unmount();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
  });
});
