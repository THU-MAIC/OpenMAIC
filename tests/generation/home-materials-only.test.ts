// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClassicHomePage } from '@/app/classic-home';
import { ThemeProvider } from '@/lib/hooks/use-theme';
import { modelSettingsClient } from '@/lib/model-settings/client';
import { useAgentRegistry } from '@/lib/orchestration/registry/store';
import { useSettingsStore } from '@/lib/store/settings';
import type { CourseMaterialEntry } from '@/lib/generation-run-client/use-course-materials';
import { modelSettingsViewFor } from '../helpers/model-settings-view';
import { makeView, workspaceProvider } from '../model-settings/fixtures';

const { materials, startClassicRun } = vi.hoisted(() => ({
  materials: { current: [] as CourseMaterialEntry[] },
  startClassicRun: vi.fn(),
}));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US', setLocale: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/adaptive/adaptive-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/adaptive/adaptive-provider')>()),
  useMobileLayout: () => false,
}));
vi.mock('@/lib/model-settings/capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/model-settings/capabilities')>()),
  requireModelCapabilities: async () => ({}),
}));
vi.mock('@/lib/generation-run-client/start', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/generation-run-client/start')>()),
  startClassicRun,
}));
vi.mock('@/lib/generation-run-client/use-course-materials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/generation-run-client/use-course-materials')>()),
  useCourseMaterials: () => ({
    materials: materials.current,
    add: vi.fn(async () => null),
    remove: vi.fn(),
    retry: vi.fn(),
    allReady: materials.current.every((entry) => entry.status === 'ready'),
    handOff: () => materials.current.flatMap((entry) => entry.materialId ?? []),
    takeBack: vi.fn(),
    verify: async () => true,
  }),
}));

const readyPdf = (): CourseMaterialEntry => ({
  id: 'local-1',
  file: new File(['%PDF-1.4'], 'lecture.pdf', { type: 'application/pdf' }),
  name: 'lecture.pdf',
  size: 8,
  lastModified: 0,
  type: 'application/pdf',
  order: 0,
  status: 'ready',
  progress: 1,
  materialId: 'mat_1',
  mime: 'application/pdf',
  mediaKind: 'document',
});

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAgentRegistry.setState({ customAgentsLoaded: true });
  useSettingsStore.setState({ agentMode: 'auto', presetAgentChoice: [] });
  startClassicRun.mockReset();
  startClassicRun.mockResolvedValue({ id: 'run_1' });
  const target = { registryId: 'acme', providerId: 'acme', modelId: 'acme-large' };
  modelSettingsClient.adopt({
    ...makeView({ providers: [workspaceProvider('acme')] }),
    slots: modelSettingsViewFor({
      llm: target,
      'course.outline': target,
      'course.content.slide': target,
      'course.actions': target,
    }).slots,
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  modelSettingsClient.adopt(null);
  vi.unstubAllGlobals();
});

async function renderHome() {
  await act(async () =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(ClassicHomePage, { maxDocumentBytes: 50 * 1024 * 1024 }),
      ),
    ),
  );
  return document.querySelector<HTMLButtonElement>('[data-testid="home-generate"]')!;
}

it('keeps Enter Classroom disabled with neither a topic nor a material', async () => {
  materials.current = [];
  expect((await renderHome()).disabled).toBe(true);
});

it('starts a classroom from a ready material alone, asking it to teach the material', async () => {
  materials.current = [readyPdf()];
  const enter = await renderHome();
  expect(enter.disabled).toBe(false);

  await act(async () => enter.click());

  expect(startClassicRun).toHaveBeenCalledTimes(1);
  expect(startClassicRun.mock.calls[0][0]).toMatchObject({
    requirement: 'upload.materialsOnlyRequirement',
    materialIds: ['mat_1'],
  });
});

it('waits for an attached material that is still being parsed', async () => {
  materials.current = [{ ...readyPdf(), status: 'extracting' }];
  expect((await renderHome()).disabled).toBe(true);
});
