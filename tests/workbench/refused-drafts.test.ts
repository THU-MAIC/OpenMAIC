// @vitest-environment jsdom
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { RefusedDrafts } from '@/components/refused-drafts';
import {
  newWriteSession,
  rememberDraft,
  clearRefusedDrafts,
} from '@/lib/persistence/refused-drafts';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
it('offers the last in-memory draft without server access and removes it on identity change', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const session = newWriteSession();
  const stage = { id: 'a', createdAt: 1, updatedAt: 1, name: 'Before' };
  session.refusal = { code: 'SLIDE_SIZING_UPGRADE_REQUIRED' };
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const create = vi.fn((_file: Blob) => 'blob:local');
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: vi.fn() });
  vi.useFakeTimers();
  try {
    flushSync(() => {
      rememberDraft(session, stage, []);
      root.render(createElement(RefusedDrafts));
    });
    flushSync(() => rememberDraft(session, { ...stage, name: 'Last' }, []));
    host.querySelector('button')!.click();
    expect(download).toHaveBeenCalledOnce();
    expect(download.mock.contexts[0]).toHaveProperty('download', `Last-${session.id}.json`);
    for (const name of ['', '  ']) {
      flushSync(() => rememberDraft(session, { ...stage, name }, []));
      host.querySelector('button')!.click();
      expect(download.mock.contexts.at(-1)).toHaveProperty('download', `draft-${session.id}.json`);
    }
    const file = create.mock.calls[0]![0];
    vi.useRealTimers();
    const reader = new FileReader();
    const contents = new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
    });
    reader.readAsText(file);
    expect(JSON.parse(await contents)).toEqual({ stage: { ...stage, name: 'Last' }, scenes: [] });
    flushSync(() => clearRefusedDrafts());
    expect(host.querySelector('button')).toBeNull();
  } finally {
    root.unmount();
    clearRefusedDrafts();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

vi.mock('@/lib/utils/stage-storage', () => ({ saveStageDataIncremental: vi.fn() }));
it('ignores a late save refusal after the tab changes identity', async () => {
  const { useStageStore, flushStageSave } = await import('@/lib/store/stage');
  const { saveStageDataIncremental } = await import('@/lib/utils/stage-storage');
  const { getRefusedDrafts } = await import('@/lib/persistence/refused-drafts');
  let fail!: (error: unknown) => void;
  vi.mocked(saveStageDataIncremental).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const state = useStageStore.getState();
  state.setStage({ id: 'prior', name: 'Private', createdAt: 1, updatedAt: 1 });
  try {
    const pending = flushStageSave();
    await vi.waitFor(() => expect(fail).toBeDefined());
    window.dispatchEvent(new Event('auth-change'));
    fail({ status: 409, code: 'SLIDE_SIZING_UPGRADE_REQUIRED' });
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(getRefusedDrafts().size).toBe(0);
  } finally {
    state.clearStore();
  }
});
