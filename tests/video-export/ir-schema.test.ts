import { describe, expect, it } from 'vitest';

import { AnimationDescriptorSchema, laserV1, spotlightV1 } from '@/lib/choreography';
import {
  compileVideoTimeline,
  emitManifest,
  RuntimeDiagnosticSchema,
  VideoTimelineSchema,
} from '@/lib/video-export';
import { WidgetMessageSchema } from '@/lib/video-export/ir';
import { parsed } from '../helpers/parse-schema';
import { NO_ASSETS, slide, speech, stubProbe } from './helpers';

const accepted = (schema: Parameters<typeof parsed>[0], value: unknown) =>
  !Array.isArray(parsed(schema, value));

const ir = () =>
  compileVideoTimeline(
    { stage: { id: 'stg', name: 'Demo' }, scenes: [slide('s', [speech('a', 'hi')])] },
    { timing: stubProbe({ a: 2000 }), assets: NO_ASSETS },
  );

describe('the video manifest', () => {
  it('drops fields it does not know at every depth, without touching the IR', () => {
    const source = ir();
    const marked = structuredClone(source) as unknown as Record<string, never>;
    Object.assign(marked, { extra: 1 });
    Object.assign((marked.scenes as { narration: object[] }[])[0], { extra: 1 });
    Object.assign((marked.scenes as { narration: object[] }[])[0].narration[0], { extra: 1 });
    Object.assign((marked.scenes as { base: object }[])[0].base, { extra: 1 });
    const before = structuredClone(marked);
    expect(emitManifest(marked as never)).toEqual({ ...source, runtimeDiagnostics: [] });
    expect(marked).toEqual(before);
  });

  it.each<[string, (value: ReturnType<typeof ir>) => unknown]>([
    ['another version', (value) => ({ ...value, version: 999 })],
    ['another schema', (value) => ({ ...value, schema: 'x' })],
    [
      'a missing title',
      (value) => ({ ...value, scenes: [{ ...value.scenes[0], title: undefined }] }),
    ],
    ['a duration that is not a number', (value) => ({ ...value, totalDurationMs: NaN })],
    ['an endless duration', (value) => ({ ...value, totalDurationMs: Infinity })],
    [
      'an unknown scene type',
      (value) => ({ ...value, scenes: [{ ...value.scenes[0], type: 'x' }] }),
    ],
    [
      'an unknown base',
      (value) => ({ ...value, scenes: [{ ...value.scenes[0], base: { kind: 'x' } }] }),
    ],
    [
      'a fractional readiness deadline',
      (value) => ({
        ...value,
        scenes: [
          {
            ...value.scenes[0],
            base: {
              kind: 'interactive-html',
              assetId: 'a',
              contentHash: 'h',
              readyTimeoutMs: 1.5,
              settleMs: 0,
            },
          },
        ],
      }),
    ],
  ])('refuses %s', (_name, change) => {
    const value = change(ir());
    expect(accepted(VideoTimelineSchema, value)).toBe(false);
    expect(() => emitManifest(value as never)).toThrow();
  });
});

describe('a widget message', () => {
  it('keeps its own fields and any JSON state', () => {
    expect(
      parsed(WidgetMessageSchema, {
        id: 'action',
        type: 'SET_WIDGET_STATE',
        content: null,
        target: 'ignored',
        state: { a: [1, null, { b: 'c' }], 'line\nbreak': true },
      }),
    ).toEqual({
      type: 'SET_WIDGET_STATE',
      content: null,
      state: { a: [1, null, { b: 'c' }], 'line\nbreak': true },
    });
    expect(
      parsed(WidgetMessageSchema, { type: 'REVEAL_ELEMENT', target: '#a', state: {} }),
    ).toEqual({ type: 'REVEAL_ELEMENT', target: '#a' });
  });

  it('drops __proto__ keys of the state', () => {
    const message = parsed(
      WidgetMessageSchema,
      JSON.parse(
        '{"type":"SET_WIDGET_STATE","state":{"__proto__":{"a":1},"b":{"__proto__":{"c":1},"d":1}}}',
      ),
    ) as { state: { b: object } };
    expect(JSON.stringify(message)).toBe('{"type":"SET_WIDGET_STATE","state":{"b":{"d":1}}}');
    expect(Object.getPrototypeOf(message.state)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(message.state.b)).toBe(Object.prototype);
  });

  it.each<[string, unknown]>([
    ['no target', { type: 'HIGHLIGHT_ELEMENT' }],
    ['another type', { type: 'OTHER', target: 'a' }],
    ['a content that is not text', { type: 'ANNOTATE_ELEMENT', target: 'a', content: 1 }],
    ['no state', { type: 'SET_WIDGET_STATE' }],
    ['a list as state', { type: 'SET_WIDGET_STATE', state: [] }],
    ['an undefined value', { type: 'SET_WIDGET_STATE', state: { a: undefined } }],
    ['a nested NaN', { type: 'SET_WIDGET_STATE', state: { a: [{ b: NaN }] } }],
    [
      'a bad value under a key with a line break',
      { type: 'SET_WIDGET_STATE', state: { 'a\nb': NaN } },
    ],
    ['a function', { type: 'SET_WIDGET_STATE', state: { a: () => 1 } }],
    ['a date', { type: 'SET_WIDGET_STATE', state: { a: new Date(0) } }],
  ])('refuses %s', (_name, value) => {
    expect(accepted(WidgetMessageSchema, value)).toBe(false);
  });
});

describe('a runtime diagnostic', () => {
  const diagnostic = { sceneId: 's', code: 'interactive-load-timeout', message: 'm' };

  it('keeps only its own fields', () => {
    expect(parsed(RuntimeDiagnosticSchema, { ...diagnostic, extra: 1 })).toEqual(diagnostic);
  });

  it.each<[string, unknown]>([
    ['an empty scene id', { ...diagnostic, sceneId: '' }],
    ['an unknown code', { ...diagnostic, code: 'other' }],
    ['a message over 1200 UTF-16 units', { ...diagnostic, message: '😀'.repeat(601) }],
  ])('refuses %s', (_name, value) => {
    expect(accepted(RuntimeDiagnosticSchema, value)).toBe(false);
  });
});

describe('an animation descriptor', () => {
  it('ignores fields it does not know', () => {
    for (const descriptor of [spotlightV1, laserV1]) {
      expect(accepted(AnimationDescriptorSchema, descriptor)).toBe(true);
      expect(accepted(AnimationDescriptorSchema, { ...descriptor, extra: 1 })).toBe(true);
    }
  });

  const track = { property: 'x', from: 0, to: 1 };
  it.each<[string, object]>([
    ['three curve points', { ...track, easing: { type: 'cubicBezier', points: [0, 0, 0] } }],
    ['five curve points', { ...track, easing: { type: 'cubicBezier', points: [0, 0, 0, 0, 0] } }],
    ['an unknown geometry field', { ...track, from: { ref: 'z' } }],
    ['an endless value', { ...track, to: Infinity }],
    ['a word for repeat', { ...track, repeat: 'always' }],
    ['another phase', { ...track, phase: 'middle' }],
  ])('refuses %s', (_name, bad) => {
    const descriptor = { ...laserV1, layers: [{ id: 'l', tracks: [bad] }] };
    expect(accepted(AnimationDescriptorSchema, descriptor)).toBe(false);
  });
});
