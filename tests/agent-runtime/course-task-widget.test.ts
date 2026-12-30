import { describe, expect, it } from 'vitest';
import { assertCourseTaskWidget } from '@/lib/server/agent-runtime/course-task-widget';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { InteractiveContent } from '@/lib/types/stage';

const reveal =
  '<details><summary>Check your prediction</summary><p>The range increases.</p></details>';
const widget = (html: string, extra?: Partial<InteractiveContent>) =>
  assertCourseTaskWidget({ type: 'interactive', html, ...extra });

describe('unattended interactive pages', () => {
  it('accepts a functional, self-contained native disclosure', () => {
    widget(
      `<!doctype html><html><body><h1>Predict spring tides</h1><p>What changes?</p>${reveal}</body></html>`,
    );
    widget(`<section>${reveal}${reveal}</section>`, { url: '' });
    widget(`<p>x &lt; y</p>${reveal}`);
  });

  it.each([
    '<p>A static page</p>',
    '<details><summary>See why</summary></details>',
    '<details><summary> </summary><p>Answer</p></details>',
    '<details>Unlabelled</details>',
    '<!--' + reveal + '-->',
  ])('requires actionable content in %s', (html) => {
    expect(() => widget(html)).toThrow(new CourseTaskError('TASK_FORBIDDEN'));
  });

  it.each([
    '<script>void 0</script>',
    '<p>$\\href{/elsewhere}{Go}$</p>',
    '<DETAILS onToggle="void 0"></DETAILS>',
    '<meta http-equiv="refresh" content="0;url=/other">',
    '<svg><use href="/other"/></svg>',
    '<template><iframe src="/other"></iframe></template>',
    '<img src="/other">',
    '<link rel="stylesheet" href="/other">',
    '<style>@import "/other";</style>',
    '<p style="background: u&#114;l(/other)">Hidden request</p>',
    '<p>x < y</p>',
    '<form action="/other"></form>',
    '<a href="/other">Other</a>',
    '<p class="hidden" class="hidden">Malformed HTML</p>',
  ])('rejects disallowed markup alongside valid content (%s)', (extra) => {
    expect(() => widget(reveal + extra)).toThrow(new CourseTaskError('TASK_FORBIDDEN'));
  });

  it('refuses a fallback URL and runtime widget settings', () => {
    expect(() => widget(reveal, { url: '/other' })).toThrow(new CourseTaskError('TASK_FORBIDDEN'));
    expect(() => widget(reveal, { widgetType: 'game' })).toThrow(
      new CourseTaskError('TASK_FORBIDDEN'),
    );
    expect(() =>
      widget(reveal, { widgetConfig: {} as InteractiveContent['widgetConfig'] }),
    ).toThrow(new CourseTaskError('TASK_FORBIDDEN'));
  });
});

const choice = [
  '<fieldset data-maic-choice><legend>Predict the result</legend>',
  '<label><input type="radio" name="choice-1">More<span>Consider the loss.</span></label>',
  '<label><input type="radio" name="choice-1">Less<span>That accounts for the loss.</span></label>',
  '</fieldset>',
].join('');

describe('native practice with feedback', () => {
  it('accepts independent groups alongside disclosures', () => {
    widget(choice);
    widget(choice + reveal + choice.replaceAll('choice-1', 'choice-2'));
  });

  it.each([
    choice + choice,
    choice.replace('choice-1', 'choice-2'),
    choice.replaceAll('choice-1', 'arbitrary'),
    choice.replace('Predict the result', ' '),
    choice.replace(/<label>.*?<\/label>/, ''),
    choice.replace('More', ' '),
    choice.replace('Consider the loss.', ' '),
    choice.replace('More', '$x^2$'),
    choice.replace('More', '<button>Submit</button>'),
    choice.replace('radio', 'image'),
    choice.replace('radio', 'text'),
    choice.replace('data-maic-choice', 'style="display:none"'),
    choice.replace('<legend>', '<legend id="outside">'),
    choice.replace('<input', '<input form="other"'),
    choice.replace('<input', '<input checked'),
    choice.replace('<label>', '<label for="other">'),
    choice.replace('<span>', '<span onclick="void 0">'),
    choice.replace('More', '<img src="/other">'),
    choice.replace('Less', '<script>void 0</script>'),
    '<input type="radio" name="choice-1">',
  ])('refuses invalid or active choice markup %# even with a valid disclosure', (html) => {
    expect(() => widget(reveal + html)).toThrow(new CourseTaskError('TASK_FORBIDDEN'));
  });
});
