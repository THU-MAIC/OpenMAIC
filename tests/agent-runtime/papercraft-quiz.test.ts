import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '../../public/vendor/interactive/popbook@1.0.0/popbook.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['page-template.html', 1],
  ['sample-water-cycle.html', 4],
] as const)('restores the latest quiz feedback in %s after navigation', (file, page) => {
  const html = readFileSync(
    join(process.cwd(), 'skills/agent-runtime/papercraft-genui/references', file),
    'utf8',
  );
  const { document } = parseHTML(html);
  const imports = JSON.parse(
    document.querySelector('script[type="importmap"]')!.textContent!,
  ).imports;
  expect(imports).toEqual({
    three: '/vendor/interactive/three@0.160.0/build/three.module.js',
    popbook: '/vendor/interactive/popbook@1.0.0/popbook.js',
  });
  const script = document.querySelector('script[type="module"]')!.textContent!;
  expect(script).toMatch(/from ['"]popbook['"]/);
  expect(Buffer.byteLength(html)).toBeLessThan(30000);
  // Use the real lesson data, player and controls. Only the 3D scene is stubbed.
  const start = script.indexOf('const STEPS =');
  expect(start).toBeGreaterThan(0);
  const on = vi.fn();
  const parent = {};
  vi.useFakeTimers();
  vi.stubGlobal('window', { parent });
  vi.stubGlobal('document', document);
  vi.stubGlobal('addEventListener', on);
  runInNewContext(script.slice(start), {
    mount,
    book: { page: vi.fn(), go: vi.fn(), start: vi.fn() },
  });
  const message = on.mock.calls.find(([type]) => type === 'message')![1];
  const show = (solve = false) =>
    message({ source: parent, data: { type: 'SET_WIDGET_STATE', state: { page, solve } } });
  const click = (selector: string) => document.querySelector<HTMLElement>(selector)!.click();
  const feedback = () => document.getElementById('reveal')!.textContent;
  const revisit = () => {
    click('#prev');
    click('#next');
  };

  const hasPrediction = file === 'sample-water-cycle.html';
  if (hasPrediction) click('#quiz button:first-child');
  show(true);
  if (hasPrediction) expect(feedback()).toContain('You predicted salty rain. Salt stays');
  expect(feedback()).not.toMatch(/^Correct/);
  expect(document.querySelector('#quiz .wrong')).toBeNull();

  click('#quiz button:first-child');
  const incorrect = feedback();
  if (hasPrediction) expect(incorrect).toContain('You predicted salty rain. Salt stays');
  expect(incorrect).not.toMatch(/^Correct/);
  revisit();
  expect(feedback()).toBe(incorrect);
  expect(document.querySelector('#quiz button:first-child.wrong')).not.toBeNull();
  show(true);
  expect(feedback()).toBe(incorrect);

  click('#quiz button:nth-child(2)');
  revisit();
  expect(feedback()).toMatch(/^Correct/);
  if (hasPrediction) expect(feedback()).toContain('You predicted salty rain. Salt stays');
  expect(document.querySelector('#quiz button:nth-child(2).right')).not.toBeNull();
  expect(document.querySelector('#quiz .wrong')).toBeNull();
});
