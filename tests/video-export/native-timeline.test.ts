import { describe, expect, it } from 'vitest';
import { compileVideoTimeline, emitHyperframes } from '@/lib/video-export';
import { EASE_DEFS } from '@/lib/video-export/emit-hyperframes/effects';
import {
  DEFAULT_TIMELINE_SCRIPT_PATH,
  NATIVE_TIMELINE_SCRIPT,
} from '@/lib/video-export/emit-hyperframes/native-timeline';

import { NO_ASSETS, NO_PROBE, slide } from './helpers';
import { QUIZ_SCROLL_LAYOUT_720P, quizScrollScene } from './quiz-scroll-fixture';

interface MockStyle {
  opacity: string;
  visibility: string;
  display: string;
  transform: string;
  [key: string]: string;
}

interface MockElement {
  id: string;
  nodeType: number;
  style: MockStyle;
  attributes: Map<string, string>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

interface NativeTimelineChild {
  parent: NativeTimeline;
  vars: Record<string, unknown>;
  startTime(): number;
  duration(): number;
  totalDuration(): number;
  timeScale(): number;
  targets(): unknown[];
}

interface NativeTimeline {
  to(target: unknown, toVars: Record<string, unknown>, position?: number | string): NativeTimeline;
  from(
    target: unknown,
    fromVars: Record<string, unknown>,
    position?: number | string,
  ): NativeTimeline;
  fromTo(
    target: unknown,
    fromVars: Record<string, unknown>,
    toVars: Record<string, unknown>,
    position?: number | string,
  ): NativeTimeline;
  set(target: unknown, vars: Record<string, unknown>, position?: number | string): NativeTimeline;
  seek(time: number, suppressEvents?: boolean): NativeTimeline;
  time(): number;
  time(time: number, suppressEvents?: boolean): NativeTimeline;
  totalTime(): number;
  totalTime(time: number, suppressEvents?: boolean): NativeTimeline;
  progress(): number;
  progress(p: number): NativeTimeline;
  pause(time?: number): NativeTimeline;
  play(time?: number): NativeTimeline;
  paused(): boolean;
  paused(value: boolean): NativeTimeline;
  timeScale(): number;
  timeScale(scale: number): NativeTimeline;
  duration(): number;
  totalDuration(): number;
  getChildren(nested?: boolean, tweens?: boolean, timelines?: boolean): NativeTimelineChild[];
  kill(): NativeTimeline;
}

function makeElement(
  id: string,
  options: { style?: Partial<MockStyle>; attrs?: Record<string, string> } = {},
): MockElement {
  const attrs = new Map(Object.entries(options.attrs ?? {}));
  return {
    id,
    nodeType: 1,
    style: {
      opacity: '',
      visibility: '',
      display: '',
      transform: '',
      ...options.style,
    },
    attributes: attrs,
    getAttribute(name: string) {
      return attrs.has(name) ? attrs.get(name)! : null;
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, String(value));
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
  };
}

function loadRuntime(elements: MockElement[] = []) {
  const bySelector = new Map<string, MockElement[]>();
  for (const el of elements) {
    bySelector.set(`#${el.id}`, [el]);
  }
  const mockDocument = {
    querySelectorAll(selector: string) {
      return bySelector.get(selector) ?? [];
    },
  };
  const mockWindow: Record<string, unknown> = {
    getComputedStyle(el: MockElement) {
      return {
        opacity: el.style.opacity || '1',
        visibility: el.style.visibility || 'visible',
      };
    },
  };
  const boot = new Function(
    'window',
    'document',
    `${NATIVE_TIMELINE_SCRIPT}\n${EASE_DEFS}\nreturn { api: window.__openmaicTimeline, eases: { EASE_SPOTLIGHT_FADE, EASE_OUT_EXPO, EASE_LASER, EASE_IN, EASE_OUT } };`,
  );
  return boot(mockWindow, mockDocument) as {
    api: { timeline(opts?: { paused?: boolean }): NativeTimeline };
    eases: Record<string, (p: number) => number>;
  };
}

describe('native timeline runtime', () => {
  const page = (order: number) => slide(`slide-${order}`, [], { order });
  it.each([
    [quizScrollScene(0), page(1)],
    [page(0), quizScrollScene(1), page(2)],
    [page(0), quizScrollScene(1), page(2), quizScrollScene(3), page(4)],
  ])('bounds quiz crossfades on forward and backward seeks (case %#)', (...scenes) => {
    const ir = compileVideoTimeline(
      { stage: { id: 'stage', name: 'Quiz' }, scenes },
      {
        timing: NO_PROBE,
        assets: NO_ASSETS,
        quizLayout: { measureQuestionList: () => QUIZ_SCROLL_LAYOUT_720P },
      },
    );
    const html = emitHyperframes(ir).files.find((file) => file.path === 'index.html')!.content;
    const quizzes = ir.scenes.filter((scene) => scene.type === 'quiz');
    const elements = quizzes.flatMap((scene) =>
      [1, 2].map((n) => makeElement(`scene-${scene.index + 1}-visual-${n}`)),
    );
    const tl = loadRuntime(elements).api.timeline();
    new Function('tl', html.match(/^tl\..+$/gm)!.join('\n'))(tl);
    const visible = (ms: number) => {
      tl.seek(ms / 1000);
      return elements.filter((el) => el.style.visibility !== 'hidden').map((el) => el.id);
    };
    for (const scene of quizzes) {
      const [cover, list] = scene.visuals;
      expect(visible(cover.startMs)).toEqual([`scene-${scene.index + 1}-visual-1`]);
      expect(visible(list.startMs + 1000)).toEqual([`scene-${scene.index + 1}-visual-2`]);
      expect(visible(list.startMs + list.durationMs)).toEqual([]);
      if (cover.startMs > 0) expect(visible(cover.startMs - 1)).toEqual([]);
    }
  });

  it('stays deterministic and free of wall-clock or random APIs', () => {
    expect(DEFAULT_TIMELINE_SCRIPT_PATH).toBe('assets/runtime/timeline.js');
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/requestAnimationFrame\s*\(/);
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/Date\.now\s*\(/);
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/new\s+Date\s*\(/);
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/performance\.now\s*\(/);
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/Math\.random\s*\(/);
    expect(NATIVE_TIMELINE_SCRIPT).not.toMatch(/crypto\.getRandomValues\s*\(/);
  });

  it('supports pause, play, seek, time, totalTime, progress, and timeScale controls', () => {
    const box = makeElement('box');
    const { api } = loadRuntime([box]);
    const tl = api.timeline({ paused: true });

    expect(tl.paused()).toBe(true);
    tl.to('#box', { autoAlpha: 0, duration: 2, ease: 'none' }, 0);
    tl.set({}, {}, 4);

    expect(tl.duration()).toBe(4);
    expect(tl.totalDuration()).toBe(4);
    expect(tl.time()).toBe(0);
    expect(tl.progress()).toBe(0);

    tl.seek(1);
    expect(tl.time()).toBe(1);
    expect(tl.totalTime()).toBe(1);
    expect(tl.progress()).toBe(0.25);
    expect(box.style.opacity).toBe('0.5');
    expect(box.style.visibility).toBe('visible');

    tl.totalTime(2.001, true).totalTime(2, false);
    expect(tl.time()).toBe(2);
    expect(box.style.opacity).toBe('0');
    expect(box.style.visibility).toBe('hidden');

    tl.play();
    expect(tl.paused()).toBe(false);
    tl.pause(0.5);
    expect(tl.paused()).toBe(true);
    expect(tl.time()).toBe(0.5);
    expect(box.style.opacity).toBe('0.75');

    tl.progress(0);
    expect(tl.time()).toBe(0);
    expect(box.style.opacity).toBe('1');

    expect(tl.timeScale()).toBe(1);
    tl.timeScale(1.5);
    expect(tl.timeScale()).toBe(1.5);

    tl.kill();
    expect(tl.paused()).toBe(true);
    expect(tl.getChildren()).toEqual([]);
  });

  it('reproduces spotlight enter, SVG attr interpolation, eased exit, and hard kill', () => {
    const wrapper = makeElement('fx-0-1', { style: { opacity: '0', visibility: 'hidden' } });
    const cut = makeElement('fx-0-1-cut', {
      attrs: { x: '17', y: '16', width: '66', height: '66', rx: '4' },
    });
    const border = makeElement('fx-0-1-border', {
      attrs: { x: '21', y: '20', width: '58', height: '58', rx: '2', opacity: '0' },
    });
    const { api, eases } = loadRuntime([wrapper, cut, border]);
    const tl = api.timeline({ paused: true });

    tl.fromTo(
      '#fx-0-1',
      { autoAlpha: 0 },
      { autoAlpha: 1, duration: 0.3, ease: eases.EASE_SPOTLIGHT_FADE },
      2,
    );
    tl.fromTo(
      '#fx-0-1-cut',
      { attr: { x: 17, y: 16, width: 66, height: 66, rx: 4 } },
      {
        attr: { x: 25, y: 24, width: 50, height: 50, rx: 1 },
        duration: 0.6,
        ease: eases.EASE_OUT_EXPO,
      },
      2,
    );
    tl.fromTo(
      '#fx-0-1-border',
      { attr: { x: 21, y: 20, width: 58, height: 58, rx: 2 }, opacity: 0 },
      {
        attr: { x: 25, y: 24, width: 50, height: 50, rx: 1 },
        opacity: 1,
        duration: 0.5,
        ease: eases.EASE_OUT_EXPO,
      },
      2.05,
    );
    tl.to('#fx-0-1', { autoAlpha: 0, duration: 0.3, ease: eases.EASE_SPOTLIGHT_FADE }, 4.7);
    tl.set('#fx-0-1', { autoAlpha: 0 }, 5);

    // Before start: hidden and at initial SVG attributes.
    tl.time(1);
    expect(wrapper.style.opacity).toBe('0');
    expect(wrapper.style.visibility).toBe('hidden');
    expect(cut.getAttribute('x')).toBe('17');

    // Mid enter: visible with eased opacity and interpolated SVG cutout.
    tl.time(2.3);
    expect(wrapper.style.opacity).toBe('1');
    expect(wrapper.style.visibility).toBe('visible');
    expect(Number(cut.getAttribute('x'))).toBeGreaterThan(20);
    expect(Number(cut.getAttribute('x'))).toBeLessThan(25);
    expect(Number(border.style.opacity)).toBeGreaterThan(0.5);

    // Cold seek into exit fade: interpolates from 1 down to 0, not from baseline 0.
    tl.time(4.85);
    expect(Number(wrapper.style.opacity)).toBeCloseTo(1 - eases.EASE_SPOTLIGHT_FADE(0.5), 4);
    expect(wrapper.style.visibility).toBe('visible');

    // Hard kill at end and beyond.
    tl.time(5);
    expect(wrapper.style.opacity).toBe('0');
    expect(wrapper.style.visibility).toBe('hidden');

    // Backward seek reverts cleanly to mid-scene state, then before-start state.
    tl.time(3);
    expect(wrapper.style.opacity).toBe('1');
    expect(cut.getAttribute('x')).toBe('25');
    expect(border.style.opacity).toBe('1');

    tl.time(0.5);
    expect(wrapper.style.opacity).toBe('0');
    expect(wrapper.style.visibility).toBe('hidden');
    expect(cut.getAttribute('x')).toBe('17');
    expect(border.style.opacity).toBe('0');
  });

  it('reproduces laser transforms, repeated ring pulses with repeatDelay, and end kills', () => {
    const dot = makeElement('fx-0-2', { style: { opacity: '0', visibility: 'hidden' } });
    const ring = makeElement('fx-0-2-ring', { style: { opacity: '0.6' } });
    const { api, eases } = loadRuntime([dot, ring]);
    const tl = api.timeline({ paused: true });

    tl.fromTo('#fx-0-2', { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.15, ease: 'none' }, 2);
    tl.fromTo(
      '#fx-0-2',
      { x: -400, y: -200 },
      { x: 0, y: 0, duration: 0.5, ease: eases.EASE_LASER },
      2,
    );
    tl.fromTo(
      '#fx-0-2-ring',
      { scale: 1, opacity: 0.6 },
      { scale: 2.8, opacity: 0, duration: 1.5, ease: eases.EASE_OUT, repeat: 1, repeatDelay: 0.3 },
      2,
    );
    tl.to('#fx-0-2', { autoAlpha: 0, x: -400, y: -200, duration: 0.25, ease: eases.EASE_IN }, 4.75);
    tl.set('#fx-0-2', { autoAlpha: 0 }, 5);
    tl.set('#fx-0-2-ring', { opacity: 0 }, 5);

    // Mid fly-in
    tl.time(2.25);
    expect(dot.style.opacity).toBe('1');
    expect(dot.style.transform).toContain('translate3d(');
    expect(ring.style.transform).toMatch(/^scale\(/);

    // During repeatDelay (elapsed 1.6s, duration 1.5s, repeatDelay 0.3s): clamped at cycle end.
    tl.time(3.6);
    expect(ring.style.transform).toBe('scale(2.8)');
    expect(ring.style.opacity).toBe('0');

    // Second pulse starts at t = 3.8s (cycleSpan = 1.8s).
    tl.time(3.8);
    expect(ring.style.transform).toBe('scale(1)');
    expect(ring.style.opacity).toBe('0.6');

    // Hard kill at t = 5s hides both dot and ring even though ring repeat ends at 5.3s.
    tl.time(5);
    expect(dot.style.opacity).toBe('0');
    expect(dot.style.visibility).toBe('hidden');
    expect(ring.style.opacity).toBe('0');
  });

  it('toggles burned-in subtitle cues cleanly on forward and backward seeks', () => {
    const cue0 = makeElement('subtitle-cue-0', { style: { display: 'none' } });
    const cue1 = makeElement('subtitle-cue-1', { style: { display: 'none' } });
    const { api } = loadRuntime([cue0, cue1]);
    const tl = api.timeline({ paused: true });

    tl.set('#subtitle-cue-0', { display: '-webkit-box' }, 0);
    tl.set('#subtitle-cue-0', { display: 'none' }, 2);
    tl.set('#subtitle-cue-1', { display: '-webkit-box' }, 2);
    tl.set('#subtitle-cue-1', { display: 'none' }, 4);

    tl.time(0);
    expect(cue0.style.display).toBe('-webkit-box');
    expect(cue1.style.display).toBe('none');

    tl.time(2.5);
    expect(cue0.style.display).toBe('none');
    expect(cue1.style.display).toBe('-webkit-box');

    tl.time(1);
    expect(cue0.style.display).toBe('-webkit-box');
    expect(cue1.style.display).toBe('none');

    tl.time(4);
    expect(cue0.style.display).toBe('none');
    expect(cue1.style.display).toBe('none');
  });

  it('updates timeline.time() before invoking plain-object setters and reverts on backward seek', () => {
    const { api } = loadRuntime();
    const tl = api.timeline({ paused: true });
    const seenTimes: number[] = [];
    const clock = {
      get position() {
        return 0;
      },
      set position(_value: number) {
        seenTimes.push(tl.time());
      },
    };

    tl.to(clock, { position: 1, duration: 2, ease: 'none' }, 1);
    tl.set({}, {}, 4);

    // Seeking before the tween starts does not trigger the untouched clock setter.
    tl.time(0.5);
    expect(seenTimes).toEqual([]);

    // Seeking inside the span fires the setter with the new timeline.time().
    tl.time(1.5);
    expect(seenTimes).toEqual([1.5]);

    // Seeking backward before the span reverts the mutated object and fires the setter with 0.25.
    tl.time(0.25);
    expect(seenTimes).toEqual([1.5, 0.25]);
  });

  it('exposes Hyperframes child inspection metadata via getChildren()', () => {
    const el = makeElement('card');
    const { api } = loadRuntime([el]);
    const tl = api.timeline({ paused: true });

    tl.fromTo(
      '#card',
      { autoAlpha: 0 },
      { autoAlpha: 1, duration: 1.5, repeat: 1, repeatDelay: 0.3, ease: 'none' },
      2,
    );
    tl.set({}, {}, 6);

    const children = tl.getChildren(false, true, true);
    expect(children).toHaveLength(2);
    expect(children[0]!.parent).toBe(tl);
    expect(children[0]!.startTime()).toBe(2);
    expect(children[0]!.duration()).toBe(1.5);
    expect(children[0]!.totalDuration()).toBeCloseTo(3.3, 6);
    expect(children[0]!.timeScale()).toBe(1);
    expect(children[0]!.targets()).toEqual([el]);
    expect(children[0]!.vars).toMatchObject({ autoAlpha: 1, duration: 1.5 });

    expect(children[1]!.startTime()).toBe(6);
    expect(children[1]!.duration()).toBe(0);
    expect(children[1]!.totalDuration()).toBe(0);
    expect(tl.getChildren(true, false, true)).toEqual([]);
  });
});
