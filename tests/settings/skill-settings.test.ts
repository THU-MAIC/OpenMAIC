// @vitest-environment jsdom

/**
 * The settings "Skills" section seams, per the acceptance criteria:
 *
 *  1. the list renders from the API shape (`AgentSkillInfo` rows: display
 *     name + the English id, one-line description, kind/constraint pills);
 *  2. every row's Download action is a real link to the export route
 *     (`GET /api/v1/skills/:id/content`) — no client-side mock, no dead button;
 *  3. owner-skill rows appear only for the owner — rows are grouped by the
 *     registry's `source`, and the owner group shows its empty state when the
 *     owner has no skills;
 *  4. the detail view loads a user skill's body from the owner-scoped detail
 *     operation (`GET /api/v1/skills/:id`), which only serves user skills; a
 *     built-in skill's text is the SKILL.md of its zip.
 *
 * The registry and the i18n hook are mocked; the dialog primitives render for
 * real so the detail view's fetch behavior is exercised through the actual
 * component.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSkillInfo } from '@/lib/workbench/agent-skills';

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string, options?: { defaultValue?: string }) =>
    key === 'workbench.skill.description.stage-design'
      ? 'Plan the steps of a lesson.'
      : key === 'errors.SKILL_NAME_INVALID'
        ? key
        : (options?.defaultValue ?? key),
  ),
  registry: {
    skills: [] as AgentSkillInfo[],
    loading: false,
    error: null as string | null,
  },
  reload: vi.fn(async () => {}),
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: mocks.t, locale: 'en-US', setLocale: () => {} }),
}));

vi.mock('@/lib/workbench/agent-skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workbench/agent-skills')>()),
  useAgentSkills: () => ({
    skills: mocks.registry.skills,
    loading: mocks.registry.loading,
    error: mocks.registry.error,
    reload: mocks.reload,
  }),
}));

import { SkillSettings } from '@/components/settings/skill-settings';

const roots: Root[] = [];
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const userSkill = (overrides: Partial<AgentSkillInfo> = {}): AgentSkillInfo => ({
  id: 'usk_1',
  name: 'my-demo',
  title: 'My demo skill',
  description: 'A skill the owner created from chat history.',
  hasConstraints: true,
  source: 'user',
  ...overrides,
});

const builtinSkill = (overrides: Partial<AgentSkillInfo> = {}): AgentSkillInfo => ({
  id: 'stage-design',
  name: 'stage-design',
  title: 'Classroom design',
  description: 'Plans a classroom from a teaching goal.',
  hasConstraints: false,
  source: 'builtin',
  ...overrides,
});

afterEach(() => {
  mocks.t.mockClear();
  mocks.registry.skills = [];
  mocks.registry.loading = false;
  mocks.registry.error = null;
  mocks.reload.mockClear();
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(SkillSettings)));
  return host;
}

const receipt = (id: string) =>
  Response.json(
    { idempotencyKey: 'k', duplicate: false, resource: { type: 'skill', id }, seq: 1 },
    { status: 202 },
  );

/** Flush a fetch → json → state chain, then the re-render. */
async function flush() {
  await act(async () => {
    await new Promise((settle) => setTimeout(settle, 0));
  });
}

describe('the skills list renders from the API shape', () => {
  it('renders a row per skill with the display name and description, and shows the command on detail', () => {
    mocks.registry.skills = [userSkill(), builtinSkill()];
    const host = mount();

    const myRow = host.querySelector<HTMLButtonElement>(
      '[data-testid="skill-settings-row-my-demo"]',
    );
    expect(myRow).not.toBeNull();
    expect(myRow!.textContent).toContain('My demo skill');
    expect(myRow!.textContent).toContain('A skill the owner created from chat history.');

    const builtinRow = host.querySelector<HTMLButtonElement>(
      '[data-testid="skill-settings-row-stage-design"]',
    );
    expect(builtinRow).not.toBeNull();
    expect(builtinRow!.textContent).toContain('Classroom design');
    expect(builtinRow!.textContent).toContain('Plan the steps of a lesson.');
  });

  it('shows the owner group and categorized built-in groups under their headings', () => {
    mocks.registry.skills = [userSkill(), builtinSkill()];
    const host = mount();

    expect(host.querySelector('[data-testid="skill-settings-my-group"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-group-making"]')).not.toBeNull();
    expect(host.textContent).toContain('settings.skills.mySkills');
    expect(host.textContent).toContain('settings.skills.groups.making');
  });

  it('renders the loading state from the registry snapshot', () => {
    mocks.registry.skills = [];
    mocks.registry.loading = true;
    const host = mount();
    expect(host.querySelector('[data-testid="skill-settings-loading"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-my-group"]')).toBeNull();
  });

  it('renders the list-error state without empty group boxes underneath', () => {
    mocks.registry.loading = false;
    mocks.registry.error = 'workbench.skill.listFailed';
    const host = mount();
    // A failed list answers BOTH groups at once — no empty boxes underneath.
    expect(host.querySelector('[data-testid="skill-settings-list-error"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-list-retry"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-my-group"]')).toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-builtin-group"]')).toBeNull();
  });
});

describe('the download action targets the export route', () => {
  it('renders each skill detail download as a real anchor to its content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 'usk_1', content: '# Demo' })),
    );
    mocks.registry.skills = [userSkill(), builtinSkill()];
    const host = mount();

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-my-demo"]')!.click(),
    );
    await flush();
    const userDownload = host.querySelector<HTMLAnchorElement>(
      '[data-testid="skill-settings-download-my-demo"]',
    );
    expect(userDownload).not.toBeNull();
    expect(userDownload!.getAttribute('href')).toBe('/api/v1/skills/usk_1/content');
    expect(userDownload!.getAttribute('download')).toBe('my-demo-skill.zip');

    // Return to list and open the built-in skill
    const back = host.querySelector<HTMLButtonElement>(
      'button[aria-label="settings.serviceView.back"]',
    );
    await act(async () => back!.click());
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-stage-design"]')!
        .click(),
    );
    const builtinDownload = host.querySelector<HTMLAnchorElement>(
      '[data-testid="skill-settings-download-stage-design"]',
    );
    expect(builtinDownload!.getAttribute('href')).toBe('/api/v1/skills/stage-design/content');
    expect(builtinDownload!.getAttribute('download')).toBe('stage-design-skill.zip');
  });
});

describe('owner-skill rows appear only for the owner', () => {
  it('keeps owner rows in the owner group and built-in rows in their category group', () => {
    mocks.registry.skills = [userSkill(), builtinSkill()];
    const host = mount();

    const myGroup = host.querySelector('[data-testid="skill-settings-my-group"]');
    const builtinGroup = host.querySelector('[data-testid="skill-settings-group-making"]');
    expect(myGroup!.querySelector('[data-testid="skill-settings-row-my-demo"]')).not.toBeNull();
    expect(myGroup!.querySelector('[data-testid="skill-settings-row-stage-design"]')).toBeNull();
    expect(
      builtinGroup!.querySelector('[data-testid="skill-settings-row-stage-design"]'),
    ).not.toBeNull();
    expect(builtinGroup!.querySelector('[data-testid="skill-settings-row-my-demo"]')).toBeNull();
  });

  it('omits the owner group when the owner has no skills', () => {
    mocks.registry.skills = [builtinSkill()];
    const host = mount();

    expect(host.querySelector('[data-testid="skill-settings-my-group"]')).toBeNull();
  });
});

describe('owner skill controls', () => {
  it('confirms deletion from the detail view, deletes by id, and reads the list again', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith('/delete')
        ? receipt('usk_1')
        : Response.json({ id: 'usk_1', content: '# Demo' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    mocks.registry.skills = [userSkill(), builtinSkill()];
    const host = mount();

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-my-demo"]')!.click(),
    );
    await flush();

    const remove = host.querySelector<HTMLButtonElement>(
      '[data-testid="skill-settings-delete-my-demo"]',
    );
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    expect(
      document.body.querySelector('[data-testid="skill-settings-delete-dialog"]'),
    ).not.toBeNull();

    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="skill-settings-delete-confirm"]',
    );
    await act(async () => confirm!.click());
    await flush();

    const deleteCall = fetchMock.mock.calls.find(([url]) => url === '/api/v1/skills/usk_1/delete');
    expect(deleteCall).toBeDefined();
    expect(deleteCall![1]).toMatchObject({ method: 'POST' });
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="skill-settings-row-my-demo"]')).toBeNull();
  });

  it('uploads a file as base64, and reads the list again', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => receipt('usk_2'));
    vi.stubGlobal('fetch', fetchMock);
    mocks.registry.skills = [builtinSkill()];
    const host = mount();
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="skill-settings-upload-input"]',
    );
    const file = new File(['skill zip bytes'], 'my-uploaded-skill.zip', {
      type: 'application/zip',
    });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => input!.dispatchEvent(new Event('change', { bubbles: true })));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/skills');
    expect(init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(init!.body as string)).toEqual({
      fileName: 'my-uploaded-skill.zip',
      content: btoa('skill zip bytes'),
    });
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['SKILL_NAME_INVALID', 'errors.SKILL_NAME_INVALID'],
    ['SKILL_INVALID', 'settings.skills.uploadFailed'],
  ])('explains upload refusal %s', async (code, expected) => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code, message: 'Technical details' } }, { status: 400 }),
    );
    const host = mount();
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="skill-settings-upload-input"]',
    );
    Object.defineProperty(input, 'files', { value: [new File(['skill'], 'SKILL.md')] });
    await act(async () => input!.dispatchEvent(new Event('change', { bubbles: true })));
    await flush();

    expect(host.querySelector('[data-testid="skill-settings-action-error"]')?.textContent).toBe(
      expected,
    );
    expect(mocks.reload).not.toHaveBeenCalled();
  });

  it('never renders delete controls on built-in rows', () => {
    mocks.registry.skills = [builtinSkill()];
    const host = mount();
    const row = host.querySelector('[data-testid="skill-settings-row-stage-design"]');
    expect(row!.querySelector('[data-testid^="skill-settings-delete-"]')).toBeNull();
    expect(host.querySelector('[data-testid="skill-settings-delete-stage-design"]')).toBeNull();
  });
});

describe('the detail view', () => {
  it('loads a user skill body and renders it', async () => {
    const content = '# My demo skill\n\nFull SKILL.md body.';
    const fetchMock = vi.fn(async (_url: string) => Response.json({ id: 'usk_1', content }));
    vi.stubGlobal('fetch', fetchMock);

    mocks.registry.skills = [userSkill()];
    const host = mount();

    const row = host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-my-demo"]');
    expect(row).not.toBeNull();
    await act(async () => row!.click());
    await flush();

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/skills/usk_1');
    const detail = host.querySelector('[data-testid="skill-settings-detail"]');
    expect(detail).not.toBeNull();
    expect(detail!.textContent).toContain('/my-demo');
    await vi.waitFor(async () => {
      await flush();
      expect(
        detail!.querySelector('[data-testid="skill-settings-detail-content"]')?.textContent,
      ).toContain('Full SKILL.md body.');
    });
    const download = host.querySelector<HTMLAnchorElement>(
      '[data-testid="skill-settings-download-my-demo"]',
    );
    expect(download!.getAttribute('href')).toBe('/api/v1/skills/usk_1/content');
  });

  it('reads a built-in skill from its zip, never from the detail route', async () => {
    const zip = new JSZip();
    zip.file(
      'stage-design/SKILL.md',
      '---\nname: stage-design\ntitle: Classroom design\n---\n\n# Classroom design\n\nPlan first.\n',
    );
    const bytes = await zip.generateAsync({ type: 'arraybuffer' });
    const fetchMock = vi.fn(async (_url: string) => new Response(bytes));
    vi.stubGlobal('fetch', fetchMock);

    mocks.registry.skills = [builtinSkill()];
    const host = mount();
    const row = host.querySelector<HTMLButtonElement>(
      '[data-testid="skill-settings-row-stage-design"]',
    );
    expect(row!.textContent).toContain('/stage-design');
    await act(async () => row!.click());
    await vi.waitFor(async () => {
      await flush();
      expect(
        host.querySelector('[data-testid="skill-settings-detail-content"]')?.textContent,
      ).toContain('Plan first.');
    });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/skills/stage-design/content',
    ]);
    const detail = host.querySelector('[data-testid="skill-settings-detail"]');
    expect(detail!.textContent).toContain('Plan the steps of a lesson.');
    expect(detail!.textContent).toContain('/stage-design');
    // Neither the front matter nor a heading that repeats the title.
    expect(detail!.textContent).not.toContain('name: stage-design');
    expect(detail!.querySelectorAll('h1')).toHaveLength(0);
  });

  it('copies the command, also on a page without a clipboard', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 'usk_1', content: '# Demo' })),
    );
    let copied = '';
    document.execCommand = vi.fn(() => {
      copied = document.querySelector('textarea')?.value ?? '';
      return true;
    });
    mocks.registry.skills = [userSkill()];
    const host = mount();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-my-demo"]')!.click(),
    );
    await flush();
    const copy = host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-copy"]')!;
    await act(async () => copy.click());
    await flush();
    expect(copied).toBe('/my-demo');
    expect(copy.textContent).toBe('settings.unimported.keyCopied');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('shows an error with retry when the detail request fails', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    mocks.registry.skills = [userSkill()];
    const host = mount();

    const row = host.querySelector<HTMLButtonElement>('[data-testid="skill-settings-row-my-demo"]');
    await act(async () => row!.click());
    await flush();

    const detail = host.querySelector('[data-testid="skill-settings-detail"]');
    expect(detail!.querySelector('[data-testid="skill-settings-detail-error"]')).not.toBeNull();
    expect(detail!.querySelector('[data-testid="skill-settings-detail-retry"]')).not.toBeNull();
  });
});

describe('the settings surface mounts the section', () => {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

  it('adds skills to the SettingsSection union', () => {
    const types = read('lib/types/settings.ts');
    expect(types).toContain("| 'skills'");
  });

  it('renders SkillSettings when the skills section is active', () => {
    const dialog = read('components/settings/index.tsx');
    expect(dialog).toContain("import { SkillSettings } from './skill-settings'");
    expect(dialog).toContain("{active === 'skills' && <SkillSettings />}");
    expect(dialog).toContain("{ id: 'skills', icon: Sparkles, label: 'settings.skills.nav' }");
  });
});
