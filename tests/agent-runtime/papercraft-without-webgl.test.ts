import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';
import { ART, create, mount } from '../../public/vendor/interactive/popbook@1.0.0/popbook.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A 2D context that accepts every drawing call. There is no WebGL context. */
function drawing2d(): unknown {
  const values: Record<string, unknown> = {
    measureText: () => ({ width: 10 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
  };
  return new Proxy(values, {
    get: (target, key) => target[key as string] ?? (() => undefined),
    set: (target, key, value) => Reflect.set(target, key, value),
  });
}

it('shows the lesson with its pieces laid out flat when WebGL is missing', () => {
  const html = readFileSync(
    'skills/agent-runtime/papercraft-genui/references/page-template.html',
    'utf8',
  );
  const { document } = parseHTML(html);
  const createElement = document.createElement.bind(document);
  const element = (name: string) => {
    const node = createElement(name);
    if (name === 'canvas') {
      Object.defineProperty(node, 'getContext', {
        value: (kind: string) => (kind === '2d' ? drawing2d() : null),
      });
    }
    return node;
  };
  document.createElement = element as typeof document.createElement;
  document.createElementNS = ((_: string, name: string) =>
    element(name)) as typeof document.createElementNS;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('window', { parent: {} });
  vi.stubGlobal('document', document);
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 720);
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal('addEventListener', vi.fn());
  vi.stubGlobal('requestAnimationFrame', vi.fn());

  const script = document.querySelector('script[type="module"]')!.textContent!;
  const flap = `book.flap('place1', { id: 'flap', title: 'Secret', under: secret });`;
  const secret = vi.fn();
  runInNewContext(script.replace(/import .*?;/, '').replace('const STEPS', `${flap} const STEPS`), {
    secret,
    ART,
    create: (options: Record<string, unknown>) => create({ ...options, el: document.body }),
    mount: (book: unknown, steps: unknown, options: object) =>
      mount(book, steps, { ...options, labels: { flat: 'No 3D here.' } }),
  });

  expect(document.getElementById('sum')!.textContent).toBe('Title');
  const flat = document.getElementById('flat')!;
  expect(flat.textContent).toContain('No 3D here.');
  // The page's own pieces, with their pictures and names. The decoration of every page is left out.
  expect([...flat.querySelectorAll('button')].map((piece) => piece.textContent)).toEqual([
    'Name',
    'Secret',
  ]);
  expect(flat.querySelectorAll('canvas')).toHaveLength(2);
  // Printed on the page, and once more for the flat picture of the open flap.
  expect(secret).toHaveBeenCalledTimes(2);
  flat.querySelector('button')!.click();
  expect(document.getElementById('note')!.textContent).toContain('A short note appears on tap.');

  document.getElementById('next')!.click();
  expect(flat.querySelectorAll('canvas')).toHaveLength(1);
  expect(flat.textContent).not.toContain('Name');
  document.getElementById('next')!.click();
  expect(flat.querySelectorAll('canvas')).toHaveLength(3);
});
