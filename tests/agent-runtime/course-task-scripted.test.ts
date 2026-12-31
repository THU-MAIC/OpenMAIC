import { describe, expect, it } from 'vitest';
import { checkScriptedHtml } from '@/lib/server/agent-runtime/course-task-scripted';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';

const activity = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>button { background: linear-gradient(orange, gold) }</style></head>
<body><button id="pick">Try</button><output id="score"></output>
<script>
  const label = 'Sample: <img src="demo">', points = [0, 1];
  document.querySelector('#pick').onclick = () => {
    document.querySelector('#score').textContent = points[0] < 1 ? label : 'OK';
  };
</script></body></html>`;

describe('self-contained activities for isolated playback', () => {
  it('allows inline scripts without treating their strings as HTML or running them', () => {
    expect(checkScriptedHtml(activity)).toBeUndefined();
  });

  it('allows local SVG paint references inside a scripted activity', () => {
    expect(checkScriptedHtml(activity + '<svg><path fill="url(#color)"/></svg>')).toBeUndefined();
  });

  it('reports a format issue without echoing broken markup', () => {
    expect(checkScriptedHtml(activity.replace('Try', 'x &lt; y'))).toBeUndefined();
    expect(checkScriptedHtml('<details><summary>Try</summary>Yes</details>')).toBe(
      'interactive-script-format',
    );
    expect(checkScriptedHtml('<p>plain text</p>')).toBe('interactive-script-format');
    expect(checkScriptedHtml(activity.replace('Try', 'x < y'))).toBe('interactive-script-format');
  });

  it.each([
    '<script src="/other"></script>',
    '<script type="module">import "other"</script>',
    '<meta http-equiv="refresh" content="0;url=/other">',
    '<base href="/other">',
    '<a href="https://example.org">other</a>',
    '<form action="/other"></form>',
    '<button formaction="/other">Go</button>',
    '<template><img src="/other"></template>',
    '<iframe srcdoc="x"></iframe>',
    '<audio controls></audio>',
    '<object data="/other"></object>',
    '<svg><image xlink:href="/other" /></svg>',
    '<svg><rect fill="url(/other)" /></svg>',
    '<img src="data:image/png;base64,AA==">',
    '<style>@import "/other";</style>',
    '<p style="background: u&#114;l(/other)">content</p>',
    '<style>p{background:image-set("/other" 1x)}</style>',
    '<style>p{background:u\\72l(/other)}</style>',
    '<p>$x^2$</p>',
  ])('rejects external capabilities even after an ordinary markup error %#', (extra) => {
    expect(() => checkScriptedHtml(activity.replace('Try', 'x < y') + extra)).toThrow(
      new CourseTaskError('TASK_FORBIDDEN'),
    );
  });
});
