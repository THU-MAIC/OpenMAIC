// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ProjectTerminal } from '@/components/sandbox/project-terminal';

const output = vi.hoisted(() => ({ line: vi.fn(), bytes: vi.fn() }));
vi.mock('@/lib/i18n', () => ({ getClientTranslation: (key: string) => key }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon() {}
    open() {}
    dispose() {}
    onData() {
      return { dispose: () => {} };
    }
    writeln = output.line;
    write(data: Uint8Array, finish: () => void) {
      output.bytes([...data]);
      finish();
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));

it.each(['sandbox', 'runtime'])(
  'displays %s terminal events once without automatic replay',
  async (source) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const frame = (type: string, data: object = {}) =>
      (source === 'runtime' ? 'event: ' + type + '\n' : '') +
      'data: ' +
      JSON.stringify({ type, ...data }) +
      '\n\n';
    const stream = vi.fn(
      async () =>
        new Response(
          frame('ready') + ': ping\n\n' + frame('output', { base64: 'YQ==' }) + frame('exit'),
        ),
    );
    vi.stubGlobal('fetch', stream);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(ProjectTerminal, {
            environmentId: 'workspace',
            terminalId: 'term',
            transport: source === 'runtime' ? { stream, send: vi.fn() } : undefined,
          }),
        );
      });
      await act(async () => {
        await vi.waitFor(() => expect(output.bytes).toHaveBeenCalledWith([97]));
      });
      expect(output.line).toHaveBeenCalledWith('sandbox.terminalConnected');
      expect(stream).toHaveBeenCalledOnce();
      expect(output.bytes).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      vi.clearAllMocks();
    }
  },
);
