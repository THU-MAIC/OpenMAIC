import { describe, expect, it } from 'vitest';
import type { PPTLineElement } from '@openmaic/dsl';
import { createRedrawGuard } from '@/lib/chat/pi/whiteboard-redraw';

function line(id: string, left = 10): PPTLineElement {
  return {
    id,
    type: 'line',
    left,
    top: 0,
    width: 2,
    start: [0, 0],
    end: [40, 20],
    color: '#123456',
    style: 'solid',
    points: ['', ''],
  };
}
function state(lastSeq: number, elements: PPTLineElement[]) {
  return {
    sessionId: 's',
    lastSeq,
    whiteboard: { id: 'board', viewportSize: 1000, viewportRatio: 0.5625, elements },
  };
}
function tool(name: string, args: Record<string, unknown> = {}) {
  return { type: 'toolCall' as const, id: 'call-' + name, name, arguments: args };
}
const remove = (elementId: string) => tool('wb_delete', { elementId });
const draw = tool('wb_draw_line');

describe('Native delete and redraw cycles', () => {
  function repeat(clear = false) {
    const guard = createRedrawGuard();
    for (let i = 0; i < 3; i++) {
      guard.observe(state(i * 2, [line('line-' + i)]), i * 2);
      expect(guard.shouldStop({ content: [clear ? tool('wb_clear') : remove('line-' + i)] })).toBe(
        false,
      );
      guard.observe(state(i * 2 + 1, []), i * 2 + 1);
      expect(guard.shouldStop({ content: [draw] })).toBe(false);
    }
    return guard;
  }
  it('preserves the restored drawing before the fourth identical delete', () => {
    const g = repeat();
    g.observe(state(6, [line('new')]), 6);
    expect(g.shouldStop({ content: [remove('new')] })).toBe(true);
  });
  it('also recognizes a repeated clear of the same nonempty board', () => {
    const g = repeat(true);
    g.observe(state(6, [line('new')]), 6);
    expect(g.shouldStop({ content: [tool('wb_clear')] })).toBe(true);
  });
  it('allows corrections to position, markers and style', () => {
    for (const change of [
      { left: 11 },
      { color: '#000000' },
      { points: ['', 'arrow'] as PPTLineElement['points'] },
    ]) {
      const g = repeat();
      g.observe(state(6, [{ ...line('new'), ...change }]), 6);
      expect(g.shouldStop({ content: [remove('new')] })).toBe(false);
    }
  });
  it('resets on an intervening writer or an unavailable read', () => {
    for (const next of [undefined, state(7, [line('new')])]) {
      const g = repeat();
      g.observe(next, 6);
      expect(g.shouldStop({ content: [remove('new')] })).toBe(false);
    }
  });
  it('compares the targets as well as the board, counting each batch only once', () => {
    for (const lastTargets of [
      ['b', 'c'],
      ['a', 'c'],
    ]) {
      const g = createRedrawGuard();
      for (let i = 0; i < 4; i++) {
        const keys = ['a', 'b', 'c'];
        const targets = i === 3 ? lastTargets : ['b', 'c'];
        g.observe(
          state(
            4 * i,
            keys.map((k, j) => line(j === 0 ? 'a' : k + i, 10 * j)),
          ),
          4 * i,
        );
        expect(g.shouldStop({ content: targets.map((k) => remove(k === 'a' ? 'a' : k + i)) })).toBe(
          i === 3 && lastTargets[0] === 'b',
        );
        if (i < 3) {
          g.observe(state(4 * i + 2, [line('a', 0)]), 4 * i + 2);
          g.shouldStop({ content: [draw, draw] });
        }
      }
    }
  });

  it('does not count failed deletes or multiple calls in one response as separate cycles', () => {
    const g = createRedrawGuard();
    for (let i = 0; i < 6; i++) {
      g.observe(state(0, [line('a'), line('b'), line('c'), line('d')]), 0);
      expect(g.shouldStop({ content: ['a', 'b', 'c', 'd'].map(remove) })).toBe(false);
    }
  });
  it('does not stop a mixed correction or a missing target', () => {
    for (const content of [
      [remove('new'), draw],
      [remove('old')],
      [remove('new'), remove('new')],
    ]) {
      const g = repeat();
      g.observe(state(6, [line('new')]), 6);
      expect(g.shouldStop({ content })).toBe(false);
    }
  });
});
