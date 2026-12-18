import { describe, expect, it } from 'vitest';
import { samePreviewBehavior } from '@/lib/server/pbl-v3/preview-presentation';

const original = `<style>body { background: navy }</style>
<h1>Game</h1><button id="up" onclick="move(1)">Go</button>
<script>
const sprite = { colors: { K: '#1f2a44', W: '#f8fbff', O: '#ffb020' } };
function move(n) { fetch('/move?n=' + n); }
</script>`;

describe('preview presentation edits', () => {
  it('accepts CSS, display copy and canvas palette edits together', () => {
    const revised = original
      .replace('navy', 'purple')
      .replace('<h1>Game', '<h1 style="color: white">Play')
      .replace('#1f2a44', '#221a4d')
      .replace('#f8fbff', '#f7f5ff')
      .replace('#ffb020', '#ffc247');
    expect(samePreviewBehavior(original, revised)).toBe(true);
    expect(samePreviewBehavior('<p>Start</p>', '<style>p{color:red}</style><p>Go</p>')).toBe(true);
  });

  it.each([
    ['move(1)', 'move(2)'],
    ['/move', '/jump'],
    ['id="up"', 'id="down"'],
    ['#1f2a44', 'token'],
    ['K:', 'B:'],
    ['navy', 'red}</style><script>move(2)</script><style>body { color: red'],
  ])('keeps changes to %s separate', (from, to) => {
    expect(samePreviewBehavior(original, original.replace(from, to))).toBe(false);
  });

  it.each([
    '<textarea>A</textarea>',
    '<option>A</option>',
    '<script type="application/json">{"value":"A"}</script>',
    '<script>const template = "<style>A</style>"</script>',
    '<template><p>A</p></template>',
    '<svg><style><script>A</script></style></svg>',
  ])('retains non-display content in %s', (source) => {
    expect(samePreviewBehavior(source, source.replace('A', 'B'))).toBe(false);
  });

  it('preserves unrelated hex literals and detects palette changes combined with logic changes', () => {
    const script = '<script>const id = "#abcdef";</script>';
    expect(samePreviewBehavior(script, script.replace('abcdef', '112233'))).toBe(false);
    const revised = original.replace('#1f2a44', '#221a4d').replace('+ n', '+ n * 2');
    expect(samePreviewBehavior(original, revised)).toBe(false);
  });
});
