// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PBLV2SubmissionPanel } from '@/components/scene-renderers/pbl/v2/submission';
import { PBLV2Workspace } from '@/components/scene-renderers/pbl/v2/workspace';
import type { PBLProjectV2, PBLSubmission } from '@/lib/pbl/v2/types';

const { send, putAsset, pool, error, uploadBlobToStorage, useGuidedStudy } = vi.hoisted(() => ({
  send: vi.fn(),
  useGuidedStudy: vi.fn(),
  putAsset: vi.fn(),
  pool: { resolve: vi.fn(), release: vi.fn() },
  error: vi.fn(),
  uploadBlobToStorage: vi.fn(),
}));
vi.mock('@/components/scene-renderers/pbl/v2/guided-study', () => ({
  useGuidedStudy,
}));
vi.mock('@/components/scene-renderers/pbl/v2/agent-tabs', () => ({ PBLV2AgentTabs: () => null }));
vi.mock('@/components/scene-renderers/pbl/v2/sidebar', () => ({ PBLV2Sidebar: () => null }));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string, args?: { filename?: string }) => args?.filename ?? key }),
}));
vi.mock('@/lib/model-settings/use-model-settings', () => ({ useModelSettingsView: () => ({}) }));
vi.mock('@/lib/model-settings/capabilities', () => ({
  effectiveTarget: () => null,
  targetSupportsVision: () => true,
}));
vi.mock('@/lib/store/stage', () => ({ useStageStore: { getState: () => ({}) } }));
vi.mock('@/lib/media/asset-pool', () => ({ putAsset, getAssetPool: () => pool }));
vi.mock('@/lib/storage/client', () => ({ uploadBlobToStorage }));
vi.mock('sonner', () => ({ toast: { error } }));

let host: HTMLDivElement;
let root: Root;
const revoke = vi.fn();
const download = vi.fn();
const dialog = () => host.querySelector('[role="dialog"]');
const text = () => host.querySelector('textarea')!;
const click = (button: HTMLButtonElement) => act(async () => button.click());
const modalAction = (name: string) =>
  click(
    Array.from(dialog()!.querySelectorAll('button')).find(
      (b) => b.textContent === 'pbl.v2.submission.' + name,
    )!,
  );
const submit = () => modalAction('submitOutput');
const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;

beforeEach(() => {
  vi.resetAllMocks();
  useGuidedStudy.mockReturnValue({ act: send, revision: 1 });
  send.mockResolvedValue(true);
  putAsset.mockResolvedValue('ast_upload');
  pool.resolve.mockResolvedValue('blob:original');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:preview';
      static revokeObjectURL = revoke;
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    download(this.href, this.download);
  });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function submissionProject(
  submissions: Partial<PBLSubmission>[],
  taskId: string,
  roleplay = false,
) {
  return {
    milestones: [
      {
        id: 'ms',
        status: 'active',
        scenarioStage: roleplay ? 'roleplay' : undefined,
        microtasks: [{ id: taskId, status: 'todo', title: 'Task' }],
      },
    ],
    submissions: submissions.map((s, i) => ({
      id: String(i),
      kind: 'file',
      microtaskId: 'task',
      createdAt: '2026-01-01',
      ...s,
    })),
  } as PBLProjectV2;
}

async function mount(
  submissions: Partial<PBLSubmission>[] = [],
  taskId = 'task',
  roleplay = false,
) {
  const project = submissionProject(submissions, taskId, roleplay);
  await act(async () =>
    root.render(createElement(PBLV2SubmissionPanel, { project, onProjectChange: vi.fn() })),
  );
  if (!submissions.length && !dialog()) await click(button('aside button'));
}

async function select(file: File) {
  if (!host.querySelector('input')) await modalAction('uploadTab');
  const input = host.querySelector('input')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function edit(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      text(),
      value,
    );
    text().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('previews a pasted 5 MiB image locally and keeps both caption and original across retries', async () => {
  await mount();
  await edit('Caption');
  const file = new File([new Uint8Array(5 * 1024 * 1024)], 'work.JPG');
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: { items: [{ type: 'image/jpeg', getAsFile: () => file }] },
  });
  await act(async () => {
    text().dispatchEvent(paste);
  });
  expect(paste.defaultPrevented).toBe(true);
  expect(host.querySelector('img')?.src).toBe('blob:preview');
  expect(putAsset).not.toHaveBeenCalled();
  putAsset.mockRejectedValueOnce(new Error('offline'));
  await submit();
  expect(host.querySelector('[role=alert]')?.textContent).toBe('upload.materialUploadFailed');
  expect(send).not.toHaveBeenCalled();
  expect(text().value).toBe('Caption');
  send.mockImplementationOnce(async (_intent, onRefused) => {
    onRefused('Sign in to continue.');
    return false;
  });
  await submit();
  expect(dialog()?.querySelector('[role=alert]')?.textContent).toBe('Sign in to continue.');
  expect(text().value).toBe('Caption');
  await submit();
  expect(putAsset).toHaveBeenCalledTimes(2);
  expect(putAsset).toHaveBeenCalledWith(file, { contentType: 'image/jpeg' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.lastCall?.[0]).toEqual({
    action: 'submit',
    submission: {
      microtaskId: 'task',
      kind: 'file',
      content: 'Caption',
      filename: 'work.JPG',
      mimeType: 'image/jpeg',
      fileAssetId: 'ast_upload',
    },
  });
  expect(uploadBlobToStorage).not.toHaveBeenCalled();
  expect(dialog()).toBeNull();
  expect(revoke).toHaveBeenCalledWith('blob:preview');
});

it('retains the PDF original while submitting the edited extraction', async () => {
  await mount();
  const parse = vi.fn().mockResolvedValue(Response.json({ data: { markdown: 'Parsed' } }));
  vi.stubGlobal('fetch', parse);
  const pdf = new File(['PDF'], 'work.pdf', { type: 'application/pdf' });
  await select(pdf);
  expect(parse).toHaveBeenCalledWith('/api/parse-pdf', expect.objectContaining({ method: 'POST' }));
  expect(parse.mock.calls[0][1].body.get('providerId')).toBeNull();
  expect(text().value).toBe('Parsed');
  await edit('Edited');
  await submit();
  expect(putAsset).toHaveBeenCalledWith(pdf, { contentType: 'application/pdf' });
  expect(send.mock.lastCall?.[0]).toEqual({
    action: 'submit',
    submission: {
      microtaskId: 'task',
      kind: 'file',
      content: 'Edited',
      filename: 'work.pdf',
      mimeType: 'application/pdf',
      fileAssetId: 'ast_upload',
    },
  });
  expect(uploadBlobToStorage).not.toHaveBeenCalled();
});

it('drops the previous reference on rejected replacement and submits the final edited code only', async () => {
  await mount();
  await select(new File(['image'], 'x.png'));
  send.mockResolvedValueOnce(false);
  await submit();
  await select(new File(['invalid'], 'file.bin'));
  expect(host.querySelector('[role=alert]')?.textContent).toBe('edit.asset.invalidType');
  await select(new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.png'));
  expect(host.querySelector('img')).toBeNull();
  expect(host.querySelector('[role=alert]')?.textContent).toBe('pbl.v2.submission.fileTooLarge');
  await select(
    Object.assign(new File(['original'], 'script.py'), { text: async () => 'original' }),
  );
  expect(text().value).toBe('original');
  await modalAction('pasteTab');
  await edit('edited');
  await submit();
  expect(putAsset).toHaveBeenCalledTimes(1);
  expect(send.mock.lastCall?.[0]).toEqual({
    action: 'submit',
    submission: {
      microtaskId: 'task',
      kind: 'file',
      content: 'edited',
      filename: 'script.py',
    },
  });
});

it.each(['cancel', 'auth-change'])('ignores a late upload after %s', async (event) => {
  await mount();
  await select(new File(['image'], 'x.png'));
  const pending = Promise.withResolvers<string>();
  putAsset.mockReturnValueOnce(pending.promise);
  await submit();
  if (event === 'cancel') {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await click(button('[aria-label="pbl.v2.hero.close"]'));
    expect(dialog()).toBeNull();
  } else {
    window.dispatchEvent(new Event('auth-change'));
  }
  await act(async () => pending.resolve('late'));
  expect(send).not.toHaveBeenCalled();
});

it('shares the saved image lease for viewing and downloading and releases it on close', async () => {
  await mount([
    { mimeType: 'image/png', filename: 'saved.png', fileAssetId: 'ast_image', content: 'Caption' },
  ]);
  await click(button('li button'));
  expect(host.querySelector('img')?.src).toBe('blob:original');
  expect(dialog()?.textContent).toContain('Caption');
  await click(button('[aria-label="pbl.v2.submission.download"]'));
  expect(download).toHaveBeenCalledWith('blob:original', 'saved.png');
  expect(pool.resolve).toHaveBeenCalledTimes(1);
  expect(pool.release).not.toHaveBeenCalled();
  await click(button('[aria-label="pbl.v2.hero.close"]'));
  expect(pool.release).toHaveBeenCalledWith('ast_image');
});

it('reports a non-pool reference without requesting an image or downloading a substitute', async () => {
  await mount([
    { mimeType: 'image/png', filename: 'draft.png', fileAssetId: 'gen_img_1', content: 'Caption' },
  ]);
  await click(button('li button'));
  expect(dialog()?.textContent).toContain('pbl.v2.submission.readFileFailed');
  expect(dialog()?.textContent).toContain('Caption');
  await click(button('[aria-label="pbl.v2.submission.download"]'));
  expect(error).toHaveBeenCalledWith('pbl.v2.submission.readFileFailed');
  expect(pool.resolve).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

it('downloads the saved PDF and never substitutes its extracted text on failure', async () => {
  await mount([
    { mimeType: 'application/pdf', filename: 'saved.pdf', fileAssetId: 'ast_pdf', content: 'text' },
  ]);
  pool.resolve.mockResolvedValueOnce(null);
  await click(button('li button'));
  expect(error).toHaveBeenCalledWith('pbl.v2.submission.readFileFailed');
  expect(download).not.toHaveBeenCalled();
  await click(button('li button'));
  expect(download).toHaveBeenCalledWith('blob:original', 'saved.pdf');
  expect(pool.release).toHaveBeenCalledWith('ast_pdf');
});

it('removes the local preview without uploading and preserves the typed caption', async () => {
  await mount();
  await edit('Caption');
  await select(new File(['img'], 'x.png'));
  await click(button('[aria-label="pbl.v2.submission.removeImage"]'));
  expect(revoke).toHaveBeenCalledWith('blob:preview');
  expect(host.querySelector('img')).toBeNull();
  await submit();
  expect(putAsset).not.toHaveBeenCalled();
  expect(send.mock.lastCall?.[0]).toEqual({
    action: 'submit',
    submission: { microtaskId: 'task', kind: 'text', content: 'Caption' },
  });
});

it('keeps historical image URLs and plain text downloads readable without a pool lookup', async () => {
  const url = 'data:image/png;base64,QQ==';
  await mount([
    { mimeType: 'image/png', filename: 'old.png', fileUrl: url },
    { kind: 'text', content: 'answer' },
  ]);
  const [answer, image] = host.querySelectorAll<HTMLButtonElement>('li button');
  await click(image);
  expect(host.querySelector('img')?.src).toBe(url);
  const save = () => click(button('[aria-label="pbl.v2.submission.download"]'));
  await save();
  expect(download).toHaveBeenCalledWith(url, 'old.png');
  await click(button('[aria-label="pbl.v2.hero.close"]'));
  await click(answer);
  expect(dialog()?.textContent).toContain('answer');
  await save();
  expect(download).toHaveBeenCalledWith('blob:preview', 'submission.txt');
  expect(pool.resolve).not.toHaveBeenCalled();
});

it('shows the latest accepted file first and a missing caption during roleplay', async () => {
  useGuidedStudy.mockReturnValue({ act: send, revision: 2, failureCode: 'IMAGE_NEEDS_CAPTION' });
  await mount(
    [
      { filename: 'old.png', createdAt: '2026-01-01T00:02:00Z' },
      { filename: 'current.png', createdAt: '2026-01-01T00:00:00Z' },
    ],
    'task',
    true,
  );
  expect(host.querySelector('li')?.textContent).toContain('current.png');
  expect(host.querySelector('[role=alert]')?.textContent).toBe(
    'pbl.v2.submission.imageNeedsCaptionNoVision',
  );
});

it.each(['before', 'during'])(
  'checks progress %s upload and waits for confirmation before retrying',
  async (when) => {
    await mount();
    await edit('A caption');
    await select(new File(['img'], 'draft.png'));
    const pending = Promise.withResolvers<string>();
    if (when === 'during') {
      putAsset.mockReturnValueOnce(pending.promise);
      await submit();
    }
    useGuidedStudy.mockReturnValue({ act: send, revision: 2 });
    await mount();
    await act(async () => pending.resolve('ast_upload'));
    await submit();
    expect(putAsset).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toContain(
      'sandbox.errors.progressChanged',
    );
    expect(text().value).toBe('A caption');
    await click(button('[role=alert] button'));
    expect(send).not.toHaveBeenCalled();
    await submit();
    expect(putAsset).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  },
);

it.each(['project', 'scenario'])(
  'keeps a %s draft for copying without submitting it to the next task',
  async (kind) => {
    const scenario = kind === 'scenario';
    async function render(advanced: boolean) {
      const project = submissionProject([], 'prepare');
      const first = project.milestones[0];
      const [next] = submissionProject([], 'next', scenario).milestones;
      next.id = 'second';
      project.milestones.push(next);
      if (scenario) {
        project.scenario = { setting: 'Interview', characters: [] };
        first.scenarioStage = 'prep';
      }
      if (advanced) {
        first.status = 'completed';
        first.microtasks[0].status = 'completed';
      } else next.status = 'locked';
      useGuidedStudy.mockReturnValue({ act: send, revision: advanced ? 2 : 1 });
      await act(async () =>
        root.render(
          createElement(PBLV2Workspace, {
            project,
            onProjectChange: vi.fn(),
            onReturnToHero: vi.fn(),
            instructorStreaming: false,
            onInstructorStreamingChange: vi.fn(),
          }),
        ),
      );
    }

    await render(false);
    expect(host.querySelector('[role=tablist]')).toBeNull();
    await click(button('aside button'));
    await edit('For the previous task');
    await select(new File(['img'], 'draft.png'));
    await render(true);
    expect(dialog()).toBeTruthy();
    expect(text().value).toBe('For the previous task');
    expect(dialog()?.querySelector('img')?.src).toBe('blob:preview');
    expect(dialog()?.querySelector('[role=alert]')?.textContent).toContain(
      'sandbox.errors.progressChanged',
    );
    expect(host.querySelector('[role=alert] button')).toBeNull();
    await submit();
    expect(putAsset).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    await click(button('[aria-label="pbl.v2.hero.close"]'));
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role=tab]');
    expect(tabs).toHaveLength(scenario ? 2 : 0);
    if (scenario) {
      await click(tabs[1]);
      expect(tabs[1].getAttribute('aria-selected')).toBe('true');
      await click(tabs[0]);
    }
    await click(button('aside button'));
    expect(text().value).toBe('');
    await edit('New work');
    await submit();
    expect(send.mock.lastCall?.[0]).toEqual({
      action: 'submit',
      submission: { microtaskId: 'next', kind: 'text', content: 'New work' },
    });
  },
);

it('keeps browser-only projects on their existing upload path', async () => {
  useGuidedStudy.mockReturnValue(undefined);
  uploadBlobToStorage.mockResolvedValue('blob:legacy');
  await mount();
  const file = new File(['img'], 'legacy.png', { type: 'image/png' });
  await select(file);
  expect(uploadBlobToStorage).toHaveBeenCalledWith(file, 'media', expect.any(AbortSignal));
  expect(host.querySelector('img')?.src).toBe('blob:legacy');
  expect(putAsset).not.toHaveBeenCalled();
});

it('never downloads a previous learner’s attachment after an account change', async () => {
  await mount([{ mimeType: 'application/pdf', filename: 'old.pdf', fileAssetId: 'ast_previous' }]);
  const pending = Promise.withResolvers<string>();
  pool.resolve.mockReturnValueOnce(pending.promise);
  await click(button('li button'));
  window.dispatchEvent(new Event('auth-change'));
  await act(async () => pending.resolve('blob:late'));
  expect(download).not.toHaveBeenCalled();
  expect(pool.release).toHaveBeenCalledWith('ast_previous');
});

it('keeps the PDF visible in paste mode until removed, retaining edits without uploading the PDF', async () => {
  await mount();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ text: 'Parsed' })));
  await select(new File(['pdf'], 'work.pdf'));
  await modalAction('pasteTab');
  await edit('New answer');
  expect(dialog()?.textContent).toContain('work.pdf');
  await click(button('[aria-label="toolbar.removeCourseMaterial"]'));
  expect(dialog()?.textContent).not.toContain('work.pdf');
  await submit();
  expect(putAsset).not.toHaveBeenCalled();
  expect(send.mock.lastCall?.[0]).toEqual({
    action: 'submit',
    submission: { microtaskId: 'task', kind: 'text', content: 'New answer' },
  });
});
