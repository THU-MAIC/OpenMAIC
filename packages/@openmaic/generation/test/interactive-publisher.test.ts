import { it, expect } from 'vitest';
import { installInteractivePublisher as install } from '../src/interactive-publisher.js';

const call = '<script>function update(){publishState({summary:"Ready",state:{}})}</script>';
it('supplies one publisher before direct calls even when only a button calls update', () => {
  const html = '<main id="experiment"><button onclick="update()">Go</button></main>' + call + call;
  const output = install(html);
  expect(output.indexOf('function publishState(')).toBeGreaterThan(0);
  expect(output.indexOf('function publishState(')).toBeLessThan(output.indexOf(call));
  expect(output.match(/function publishState/g)).toHaveLength(1);
  expect(install(output)).toBe(output);
});
it.each([
  'function publishState(){}',
  'const publishState = () => {};',
  'window.publishState ||= custom;',
  'if(typeof publishState==="undefined") init();',
  'globalThis["publishState"]=custom',
  'function nested(publishState){publishState()}',
  'const malformed = ; publishState()',
])('preserves possible custom publishers anywhere in the document: %s', (js) => {
  const custom = '<script>' + js + '</script>';
  for (const html of [custom + call, call + custom]) expect(install(html)).toBe(html);
});
it.each([
  '<script>/* publishState() */ const msg="publishState()"</script>',
  '<script src="a.js">publishState()</script>',
  '<script type="application/json">"publishState()"</script>',
  '<template>' + call + '</template>',
  '<textarea>' + call + '</textarea>',
  '<script>obj.publishState()</script>',
])('ignores inert text and unrelated calls: %s', (html) => expect(install(html)).toBe(html));

it('does not enable a legacy projection during an unrelated markup edit', () => {
  const original = '<main>Before</main>' + call;
  const edited = original.replace('Before', 'After');
  expect(install(edited, original)).toBe(edited);
  expect(install(edited, install(original))).toBe(install(edited));
});

it.each(['window', 'self', 'globalThis'])(
  'supports direct %s calls but preserves assignments',
  (global) => {
    const invocation = '<script>' + global + '.publishState({state:{}})</script>';
    expect(install(invocation)).toContain('function publishState(');
    const guarded = '<script>' + global + '.publishState ||= custom</script>' + invocation;
    expect(install(guarded)).toBe(guarded);
  },
);

it('supplies the writer when a separate definition was removed during editing', () => {
  const original = '<script>function publishState(o){}</script>' + call;
  expect(install(call, original)).toBe(install(call));
  expect(install(call, original)).not.toBe(call);
});

it('keeps a dormant projection disabled across line endings and label changes', () => {
  const original =
    '<h1>Old</h1><script>\r\nfunction update(){publishState({answer:42})}\r\n</script>';
  const edited = original.replace('Old', 'New');
  expect(install(edited, original)).toBe(edited);
  const normalized = edited.replaceAll('\r\n', '\n');
  expect(install(normalized, original)).toBe(normalized);
});
