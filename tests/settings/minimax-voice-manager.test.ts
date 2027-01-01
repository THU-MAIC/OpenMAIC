// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/device-storage/database';
import { deviceOwnerKey } from '@/lib/device-storage/owner-key';
import { useTTSSelection } from '@/lib/audio/use-tts-selection';
import { modelSettingsClient } from '@/lib/model-settings/client';
import type { ServiceEntry } from '@/lib/model-settings/services';
import { useSettingsStore } from '@/lib/store/settings';
import { TTSSettings } from '@/components/settings/tts-settings';
import * as accountVoices from '@/lib/audio/use-account-voices';
import type { AccountVoice, ConfiguredTTSVoice } from '@/lib/audio/types';
import { makeView, withSlots, workspaceProvider } from '../model-settings/fixtures';

const account = {
  voices: [] as AccountVoice[],
  canDeleteRemote: true,
  loading: false,
  error: null,
  refresh: vi.fn(),
};
vi.mock('@/lib/hooks/use-i18n', () => {
  const t = (key: string, { defaultValue, ...values }: Record<string, unknown> = {}) =>
    defaultValue ?? [key, ...Object.values(values)].join(' ');
  return { useI18n: () => ({ t, locale: 'en-US' }) };
});

const providerId = 'minimax-tts';
const voiceId = 'openmaic-28b05b33-f6f7-49a9-b60c-06561006229a';
const friendlyName = 'Ms. Lin';
const deleteLabel = 'settings.accountVoiceDeleteRemote MiniMax';
const unsaveLabel = 'settings.accountVoiceRemoveLocal';
const fetchRequest = vi.fn<typeof fetch>();
const play = vi.fn(async () => {});
const pause = vi.fn();
let duration = 10;
let learnerKey = 'anonymous-owner-secret';
let host: HTMLDivElement;
let root: Root;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(async () => {
  duration = 10;
  learnerKey = 'anonymous-owner-secret';
  fetchRequest.mockReset();
  play.mockClear();
  pause.mockClear();
  account.voices = [];
  account.loading = false;
  account.canDeleteRemote = true;
  account.refresh.mockReset();
  vi.spyOn(accountVoices, 'useAccountVoices').mockReturnValue(account);
  useSettingsStore.getState().setTTSVoice('female-yujie', providerId);
  await db.voiceProfiles.clear();
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    input === '/api/persistence/learner-key'
      ? Promise.resolve(Response.json({ learnerKey }))
      : fetchRequest(input, init),
  );
  vi.stubGlobal(
    'AudioContext',
    class {
      async decodeAudioData() {
        const length = Math.round(duration * 48_000);
        return {
          duration,
          length,
          sampleRate: 48_000,
          numberOfChannels: 2,
          getChannelData: () => new Float32Array(length),
        };
      }
      async close() {}
    },
  );
  vi.stubGlobal(
    'Audio',
    class {
      play = play;
      pause = pause;
    },
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:preview';
      static revokeObjectURL() {}
    },
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  window.dispatchEvent(new Event('auth-change'));
  host.remove();
  modelSettingsClient.adopt(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render({
  registryId = providerId,
  alias = 'my-minimax',
  active = true,
  keySet = true,
  source = 'workspace',
  revision = 1,
  configuredVoices,
  sibling,
}: {
  registryId?: 'minimax-tts' | 'elevenlabs-tts';
  alias?: string;
  active?: boolean;
  keySet?: boolean;
  source?: 'workspace' | 'deployment';
  revision?: number;
  configuredVoices?: ConfiguredTTSVoice[];
  sibling?: ReactNode;
} = {}) {
  const preset = registryId === 'elevenlabs-tts' ? 'elevenlabs' : 'minimax';
  const provider = {
    ...workspaceProvider(alias),
    source,
    preset,
    key: { set: keySet, mask: '…abcd' },
    voices: configuredVoices,
    capabilities: { tts: { registryId, models: [] } },
  };
  const entry: ServiceEntry = { id: alias, registryId, state: source, provider };
  const base = makeView({ providers: [provider], revision });
  const view = active
    ? withSlots(base, {
        tts: {
          effective: {
            status: 'assigned',
            resolvedAt: 'tts',
            source: 'workspace',
            requirements: [],
            providerSource: source,
            providerId: alias,
            presetId: preset,
            registryId,
            voices: configuredVoices,
          },
        },
      })
    : base;
  await act(async () => {
    modelSettingsClient.adopt(view);
    const panel = createElement(TTSSettings, { entry, view, apply: vi.fn() });
    root.render(createElement(Fragment, null, panel, sibling));
  });
}

const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll('button')];
function button(label: string, scope: ParentNode = host) {
  const match = buttons(scope).find(
    (node) => node.getAttribute('aria-label') === label || node.textContent === label,
  );
  expect(match, label).toBeDefined();
  return match!;
}
function row(name: string) {
  const match = [...host.querySelectorAll('li')].find((node) => node.textContent?.includes(name));
  expect(match, name).toBeDefined();
  return match!;
}
async function click(label: string, scope: ParentNode = host) {
  await act(async () => button(label, scope).click());
}
async function openVoiceMenu(voiceRow: HTMLElement) {
  await act(async () => {
    button('settings.more', voiceRow).dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const menu = document.querySelector<HTMLElement>('[role=menu]');
  expect(menu).not.toBeNull();
  return menu!;
}
async function chooseVoiceAction(label: string, voiceRow: HTMLElement) {
  const menu = await openVoiceMenu(voiceRow);
  const item = [...menu.querySelectorAll<HTMLElement>('[role=menuitem]')].find(
    (element) => element.textContent === label,
  );
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}
async function waitForUI(check: () => void) {
  const deadline = Date.now() + 3000;
  while (true) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 5));
    });
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
  }
}
async function createVoice() {
  await waitForUI(() => {
    expect(host.querySelector<HTMLInputElement>('input[type=file]')?.disabled).toBe(false);
  });
  const file = host.querySelector<HTMLInputElement>('#account-voice-reference')!;
  const name = host.querySelector<HTMLInputElement>('#account-voice-name')!;
  await act(async () => {
    Object.defineProperty(file, 'files', {
      configurable: true,
      value: [new File(['clip'], 'class.m4a')],
    });
    file!.dispatchEvent(new Event('change', { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      name,
      friendlyName,
    );
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitForUI(() => expect(button('settings.voxcpmAddClone').disabled).toBe(false));
  await click('settings.voxcpmAddClone');
}
function registered() {
  return Response.json({ voiceId, registered: true });
}
function dialog() {
  const element = document.querySelector<HTMLElement>('[role=alertdialog]');
  expect(element).not.toBeNull();
  return element!;
}

it.each([
  { listFailsFirst: true, sameOwner: true, expected: voiceId },
  { listFailsFirst: false, sameOwner: true, expected: voiceId },
  { listFailsFirst: true, sameOwner: false, expected: 'female-yujie' },
])(
  'restores the classroom and preview voice on a fresh page (listFailsFirst=$listFailsFirst, sameOwner=$sameOwner)',
  async ({ listFailsFirst, sameOwner, expected }) => {
    await render();
    await act(async () => {
      await deviceOwnerKey();
      useSettingsStore.getState().setTTSVoice(voiceId, providerId);
    });
    await act(async () => root.render(null));
    window.dispatchEvent(new Event('auth-change'));

    vi.mocked(accountVoices.useAccountVoices).mockRestore();
    const identity = Promise.withResolvers<Response>();
    const catalogue = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === '/api/persistence/learner-key') return identity.promise;
      if (String(input).startsWith('/api/v1/voices?')) return catalogue.promise;
      return fetchRequest(input, init);
    });
    fetchRequest.mockResolvedValue(Response.json({ audio: 'AQI=', format: 'mp3' }));
    function ClassroomVoice() {
      return createElement('output', null, useTTSSelection()?.voice);
    }
    await render({ sibling: createElement(ClassroomVoice) });
    expect(host.querySelector('output')?.textContent).toBe('female-yujie');
    const failList = () => catalogue.resolve(new Response(null, { status: 503 }));
    if (listFailsFirst) await act(async () => failList());
    await act(async () => {
      identity.resolve(Response.json({ learnerKey: sameOwner ? learnerKey : 'different-owner' }));
      await deviceOwnerKey();
    });
    expect.soft(host.querySelector('output')?.textContent).toBe(expected);
    if (!listFailsFirst) await act(async () => failList());
    await click('settings.voxcpmPreviewVoice');
    const request = fetchRequest.mock.calls.find(([input]) => input === '/api/v1/speech');
    expect(JSON.parse(String(request?.[1]?.body)).voice).toBe(expected);
  },
);

it('shows the manager only for the active configured MiniMax service and lists only custom voices', async () => {
  account.voices = [
    { id: 'public', name: 'Public system voice', kind: 'system' },
    { id: 'custom', name: 'Private designed voice', kind: 'designed' },
  ];
  await render({ active: false });
  expect(host.querySelector('input[type=file]')).toBeNull();
  await render({ keySet: false });
  expect(host.querySelector('input[type=file]')).toBeNull();
  await render();
  expect(host.querySelector('input[type=file]')).not.toBeNull();
  expect(host.textContent).not.toContain('Public system voice');
  expect(row('Private designed voice').textContent).toContain('Private designed voice');
  expect(fetchRequest).not.toHaveBeenCalled();
});

it('switches and stops row previews independently of the selected narrator', async () => {
  account.voices = [
    { id: 'teacher', name: 'Class narrator', kind: 'clone' },
    { id: 'guide', name: 'Museum guide', kind: 'designed' },
  ];
  fetchRequest.mockImplementation(async () => Response.json({ audio: 'AQI=', format: 'mp3' }));
  await render();
  await waitForUI(() =>
    expect(host.querySelector('#account-voice-reference:enabled')).not.toBeNull(),
  );
  const narrator = row('Class narrator');
  const guide = row('Museum guide');
  const preview = 'settings.voxcpmPreviewVoice';
  const stop = 'settings.voxcpmStopPreview';
  await click('settings.serverConfig.useForNarration', narrator);
  await click(preview, narrator);
  await waitForUI(() => expect(play).toHaveBeenCalledTimes(1));
  expect(button(stop, narrator).disabled).toBe(false);
  expect(button(preview, guide).disabled).toBe(false);

  await click(preview, guide);
  await waitForUI(() => expect(play).toHaveBeenCalledTimes(2));
  expect(pause).toHaveBeenCalledTimes(1);
  expect(button(preview, narrator).disabled).toBe(false);
  expect(button('settings.serverConfig.inUse', narrator).getAttribute('aria-pressed')).toBe('true');
  await click(stop, guide);

  expect(pause).toHaveBeenCalledTimes(2);
  expect(button(preview, guide).disabled).toBe(false);
  expect(fetchRequest.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).voice)).toEqual([
    'teacher',
    'guide',
  ]);
  expect(useSettingsStore.getState().ttsVoice).toBe('teacher');
});

it('discards a preview stopped while audio is still being generated', async () => {
  account.voices = [{ id: 'guide', name: 'Museum guide', kind: 'clone' }];
  let finish!: (response: Response) => void;
  fetchRequest.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await render();
  await click('settings.voxcpmPreviewVoice', row('Museum guide'));
  await click('settings.voxcpmStopPreview', row('Museum guide'));
  await act(async () => finish(Response.json({ audio: 'AQI=', format: 'mp3' })));
  expect(play).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('settings.ttsTestSuccess');
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

it('rediscovers an activated clone after its pending preview is stopped and the local label is removed', async () => {
  vi.mocked(accountVoices.useAccountVoices).mockRestore();
  let activated = false;
  let holdNextList = false;
  let finishList!: () => void;
  let finish!: () => void;
  fetchRequest.mockImplementation(async (input, init) => {
    if (String(input).startsWith('/api/v1/voices?')) {
      if (holdNextList) {
        holdNextList = false;
        await new Promise<void>((resolve) => (finishList = resolve));
      }
      const voices: AccountVoice[] = activated
        ? [{ id: voiceId, name: 'Cloud narrator', kind: 'clone' }]
        : [];
      return Response.json({
        voices: voices.map(({ canDeleteRemote, ...voice }) => ({
          ...voice,
          canDelete: canDeleteRemote,
        })),
        canDelete: true,
      });
    }
    if (input === '/api/v1/voices' && init?.method === 'POST') {
      holdNextList = true;
      return registered();
    }
    if (input === '/api/v1/speech') {
      await new Promise<void>((resolve) => (finish = resolve));
      activated = true;
      return Response.json({ audio: 'AQI=', format: 'mp3' });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  await render();
  await createVoice();
  await waitForUI(() => row(friendlyName));
  await waitForUI(() => expect(finishList).toBeTypeOf('function'));
  await click('settings.voxcpmPreviewVoice', row(friendlyName));
  await click('settings.voxcpmStopPreview', row(friendlyName));
  await act(async () => finishList());
  await chooseVoiceAction(unsaveLabel, row(friendlyName));
  await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
  await act(async () => finish());
  await waitForUI(() => row('Cloud narrator'));
  expect(play).not.toHaveBeenCalled();
  expect(await db.voiceProfiles.get(voiceId)).toBeUndefined();
});

it('shows IDs in the list when voices share a name or only have an ID', async () => {
  account.voices = [
    { id: 'custom-01', name: 'Museum guide', kind: 'designed' },
    { id: 'custom-02', name: 'Tutor', kind: 'clone' },
    { id: 'custom-03', name: 'Tutor', kind: 'clone' },
    { id: 'unnamed-04', name: 'unnamed-04', kind: 'clone' },
  ];
  await render();
  expect(row('Museum guide').textContent).not.toContain('custom-01');
  expect(row('custom-02').textContent).toContain('Tutor');
  expect(row('custom-03').textContent).toContain('Tutor');
  expect(row('unnamed-04')).toBeDefined();
});

it('saves the returned ID with the typed name and previews it only when requested', async () => {
  fetchRequest.mockResolvedValueOnce(registered());
  await render();
  await createVoice();
  await waitForUI(() => row(friendlyName));
  const profile = await db.voiceProfiles.get(voiceId);
  expect(profile).toMatchObject({ id: voiceId, providerId, name: friendlyName, kind: 'clone' });
  expect(JSON.stringify(profile)).not.toContain('anonymous-owner-secret');
  const [path, init] = fetchRequest.mock.calls[0];
  expect(path).toBe('/api/v1/voices');
  const wire = JSON.parse(String(init?.body));
  expect(wire).toMatchObject({
    provider: providerId,
    service: 'my-minimax',
    expectedSeq: 1,
  });
  const wav = Buffer.from(wire.referenceAudio, 'base64');
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(24_000);
  expect(wav.readUInt32LE(40)).toBe(10 * 24_000 * 2);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  expect(useSettingsStore.getState().ttsVoice).toBe('female-yujie');

  await click('settings.serverConfig.useForNarration', row(friendlyName));
  expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  fetchRequest.mockResolvedValueOnce(Response.json({ audio: 'AQI=', format: 'mp3' }));
  account.refresh.mockImplementationOnce(() => {
    account.voices = [{ id: voiceId, name: 'Cloud name', kind: 'clone' }];
  });
  await click('settings.voxcpmPreviewVoice', row(friendlyName));
  expect(fetchRequest.mock.calls[1]?.[0]).toBe('/api/v1/speech');
  expect(JSON.parse(String(fetchRequest.mock.calls[1]?.[1]?.body))).toMatchObject({
    voice: voiceId,
  });

  await render();
  expect(host.querySelectorAll('li')).toHaveLength(1);
  await chooseVoiceAction(unsaveLabel, row(friendlyName));
  await waitForUI(() => row('Cloud name'));
  expect(await db.voiceProfiles.get(voiceId)).toBeUndefined();
  expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);
  expect(fetchRequest).toHaveBeenCalledTimes(2);
  const cloudMenu = await openVoiceMenu(row('Cloud name'));
  expect(cloudMenu.textContent).not.toContain(unsaveLabel);
  expect(cloudMenu.textContent).toContain(deleteLabel);
});

it('rejects a sub-ten-second upload before enrollment', async () => {
  duration = 9.99;
  await render();
  await createVoice();
  await waitForUI(() =>
    expect(host.querySelector('[role=alert]')?.textContent).toBe(
      'settings.accountVoiceReferenceHint MiniMax 10',
    ),
  );
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(await db.voiceProfiles.count()).toBe(0);
});

it.each([
  ['VOICE_SAMPLE_UNCLEAR', 'settings.voiceSampleUnclear'],
  ['VOICE_ACCOUNT_FULL', 'settings.voiceAccountFull'],
  ['GENERATION_FAILED', 'settings.voxcpmCloneSaveFailed'],
])('says what to change about a sample refused with %s', async (code, sentence) => {
  fetchRequest.mockResolvedValueOnce(
    Response.json({ error: { code, message: 'The text of the server' } }, { status: 502 }),
  );
  await render();
  await createVoice();
  await waitForUI(() =>
    expect(host.querySelector('[role=alert]')?.textContent).toContain(sentence),
  );
  expect(host.textContent).not.toContain('The text of the server');
  expect(await db.voiceProfiles.count()).toBe(0);
});

it.each([
  {
    result: 'clears the preference for a pending clone',
    configuredVoices: undefined,
    expectedVoice: '',
  },
  {
    result: 'keeps a configured voice selected',
    configuredVoices: [
      { id: 'female-yujie', name: 'Default voice' },
      { id: voiceId, name: 'Classroom narrator' },
    ],
    expectedVoice: voiceId,
  },
])('removing a local label $result', async ({ configuredVoices, expectedVoice }) => {
  fetchRequest.mockResolvedValueOnce(registered());
  await render({ configuredVoices });
  await createVoice();
  await waitForUI(() => row(friendlyName));
  await click('settings.serverConfig.useForNarration', row(friendlyName));
  expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);

  await chooseVoiceAction(unsaveLabel, row(friendlyName));
  await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
  expect(await db.voiceProfiles.get(voiceId)).toBeUndefined();
  expect(useSettingsStore.getState().ttsVoice).toBe(expectedVoice);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'keeps a voice activated by another classroom when removing its local label (initial list loading: %s)',
  async (loading) => {
    fetchRequest.mockResolvedValueOnce(registered());
    await render();
    await createVoice();
    await waitForUI(() => row(friendlyName));
    await click('settings.serverConfig.useForNarration', row(friendlyName));
    expect(account.voices).toEqual([]);
    account.loading = loading;
    account.canDeleteRemote = !loading;
    await render();
    account.refresh.mockResolvedValueOnce([{ id: voiceId, name: 'Cloud narrator', kind: 'clone' }]);
    await chooseVoiceAction(unsaveLabel, row(friendlyName));
    await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
    expect(await db.voiceProfiles.get(voiceId)).toBeUndefined();
    expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);
  },
);

it('confirms account deletion of a pending clone, keeps the local voice on refusal, and gates shared accounts', async () => {
  fetchRequest.mockResolvedValueOnce(registered());
  await render();
  await createVoice();
  await waitForUI(() => row(friendlyName));
  await click('settings.serverConfig.useForNarration', row(friendlyName));
  await chooseVoiceAction(deleteLabel, row(friendlyName));
  expect(dialog().textContent).toContain(friendlyName);
  await click('common.cancel', dialog());
  expect(fetchRequest).toHaveBeenCalledTimes(1);

  fetchRequest.mockResolvedValueOnce(
    Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'MiniMax refused this deletion' } },
      { status: 403 },
    ),
  );
  await chooseVoiceAction(deleteLabel, row(friendlyName));
  await click(deleteLabel, dialog());
  await waitForUI(() =>
    expect(host.querySelector('[role=alert]')?.textContent).toContain(
      'settings.accountVoiceDeleteFailed',
    ),
  );
  expect(await db.voiceProfiles.get(voiceId)).toBeDefined();
  expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);
  const [path, init] = fetchRequest.mock.calls[1];
  expect(path).toBe(`/api/v1/voices/${voiceId}/delete`);
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    provider: providerId,
    service: 'my-minimax',
    expectedSeq: 1,
    kind: 'clone',
  });

  await chooseVoiceAction(deleteLabel, row(friendlyName));
  account.canDeleteRemote = false;
  await render({ revision: 2 });
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
  await waitForUI(() => row(friendlyName));
  const sharedMenu = await openVoiceMenu(row(friendlyName));
  expect(sharedMenu.textContent).not.toContain(deleteLabel);
  expect(sharedMenu.textContent).toContain(unsaveLabel);
  expect(fetchRequest).toHaveBeenCalledTimes(2);
});

it('preserves a newer narration selection when deletion of a designed cloud voice finishes', async () => {
  account.voices = [{ id: 'designed-id', name: 'Narrator', kind: 'designed' }];
  await render();
  await click('settings.serverConfig.useForNarration', row('Narrator'));
  let finish!: (value: Response) => void;
  fetchRequest.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await chooseVoiceAction(deleteLabel, row('Narrator'));
  await click(deleteLabel, dialog());
  expect(fetchRequest.mock.calls[0]?.[0]).toBe('/api/v1/voices/designed-id/delete');
  expect(JSON.parse(String(fetchRequest.mock.calls[0]?.[1]?.body))).toMatchObject({
    kind: 'designed',
  });
  await act(async () => {
    useSettingsStore.getState().setTTSVoice('second-choice', providerId);
    finish(Response.json({ voiceId }));
  });
  expect(useSettingsStore.getState().ttsVoice).toBe('second-choice');
  expect(account.refresh).toHaveBeenCalled();
});

it('retains a pending clone until MiniMax confirms deletion, then clears its selected ID', async () => {
  fetchRequest.mockResolvedValueOnce(registered());
  await render();
  await createVoice();
  await waitForUI(() => row(friendlyName));
  await click('settings.serverConfig.useForNarration', row(friendlyName));
  fetchRequest.mockResolvedValueOnce(
    Response.json(
      { error: { code: 'UPSTREAM_ERROR', message: 'The provider kept it' } },
      { status: 502 },
    ),
  );
  await chooseVoiceAction(deleteLabel, row(friendlyName));
  await click(deleteLabel, dialog());
  await waitForUI(() =>
    expect(host.querySelector('[role=alert]')?.textContent).toContain(
      'settings.accountVoiceDeleteFailed',
    ),
  );
  expect(await db.voiceProfiles.get(voiceId)).toBeDefined();
  expect(useSettingsStore.getState().ttsVoice).toBe(voiceId);

  fetchRequest.mockResolvedValueOnce(Response.json({ voiceId }));
  await chooseVoiceAction(deleteLabel, row(friendlyName));
  await click(deleteLabel, dialog());
  await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
  expect(await db.voiceProfiles.get(voiceId)).toBeUndefined();
  expect(useSettingsStore.getState().ttsVoice).not.toBe(voiceId);
});

it('keeps a late enrollment with the original account when the active MiniMax alias changes', async () => {
  let finish!: (value: Response) => void;
  fetchRequest.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  await createVoice();
  await waitForUI(() => expect(fetchRequest).toHaveBeenCalledTimes(1));
  await render({ alias: 'second-minimax' });
  await act(async () => finish(registered()));
  await act(async () => {
    await vi.waitFor(async () => expect(await db.voiceProfiles.get(voiceId)).toBeDefined());
  });
  await render({ alias: 'second-minimax', revision: 2 });
  expect(host.textContent).not.toContain(friendlyName);
  expect(useSettingsStore.getState().ttsVoice).toBe('female-yujie');
  await render({ revision: 3 });
  await waitForUI(() => row(friendlyName));
});

it('hides saved voices and dismisses deletion when the browser signs into another owner with the same service', async () => {
  fetchRequest.mockResolvedValueOnce(registered());
  await render();
  await createVoice();
  await waitForUI(() => row(friendlyName));
  let finish!: (response: Response) => void;
  fetchRequest.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click('settings.voxcpmPreviewVoice', row(friendlyName));
  await chooseVoiceAction(deleteLabel, row(friendlyName));
  expect(dialog().textContent).toContain(friendlyName);

  learnerKey = 'second-owner';
  await act(async () => {
    window.dispatchEvent(new Event('auth-change'));
  });
  await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
  expect(document.querySelector('[role=alertdialog]')).toBeNull();
  expect(await db.voiceProfiles.get(voiceId)).toBeDefined();
  expect(fetchRequest).toHaveBeenCalledTimes(2);
  await act(async () => finish(Response.json({ audio: 'AQI=', format: 'mp3' })));
  expect(play).not.toHaveBeenCalled();

  learnerKey = 'anonymous-owner-secret';
  await act(async () => {
    window.dispatchEvent(new Event('auth-change'));
  });
  await waitForUI(() => row(friendlyName));
});

const elevenLabs = { registryId: 'elevenlabs-tts', alias: 'my-elevenlabs' } as const;

it('keeps a new ElevenLabs clone playable until a complete personal list rules it out', async () => {
  vi.mocked(accountVoices.useAccountVoices).mockRestore();
  const id = 'registered-voice';
  const requests: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
  fetchRequest.mockImplementation(async (input, init) => {
    if (String(input).startsWith('/api/v1/voices?')) {
      const request = Promise.withResolvers<Response>();
      requests.push(request);
      return request.promise;
    }
    if (input === '/api/v1/voices' && init?.method === 'POST')
      return Response.json({ voiceId: id, registered: true });
    throw new Error(`Unexpected request: ${input}`);
  });
  const listed = (voices: AccountVoice[]) =>
    Response.json({
      voices: voices.map(({ canDeleteRemote, ...voice }) => ({
        ...voice,
        canDelete: canDeleteRemote,
      })),
      canDelete: true,
    });
  const selectable = () => button('settings.serverConfig.useForNarration', row(friendlyName));
  await render(elevenLabs);
  await act(async () => requests[0]!.resolve(listed([])));
  await createVoice();
  await waitForUI(() => expect(requests).toHaveLength(2));
  expect(selectable().disabled).toBe(false);
  await act(async () =>
    requests[1]!.resolve(listed([{ id, name: 'Remote label', kind: 'clone' }])),
  );
  expect(selectable().disabled).toBe(false);

  await render({ ...elevenLabs, revision: 2 });
  await waitForUI(() => expect(selectable().disabled).toBe(false));
  await act(async () => requests[2]!.resolve(new Response(null, { status: 503 })));
  expect(selectable().disabled).toBe(false);
  await click('common.retry');
  await act(async () => requests[3]!.resolve(listed([])));
  expect(selectable().disabled).toBe(true);
  expect(button('settings.voxcpmPreviewVoice', row(friendlyName)).disabled).toBe(true);
  const menu = await openVoiceMenu(row(friendlyName));
  expect(menu.textContent).toContain(unsaveLabel);
  expect(menu.textContent).not.toContain('settings.accountVoiceDeleteRemote');
  expect(fetchRequest.mock.calls.some(([url]) => url === '/api/v1/speech')).toBe(false);
});

it('enrolls an ElevenLabs clone and restricts provider deletion to confirmed owned voices', async () => {
  const id = 'twentyCharacterVoice';
  account.voices = [
    { id, name: 'Account name', kind: 'clone', canDeleteRemote: true },
    { id: 'shared', name: 'Shared clone', kind: 'clone', canDeleteRemote: false },
    { id: 'library', name: 'Saved library voice', kind: 'system', canDeleteRemote: false },
  ];
  await render({ ...elevenLabs, active: false });
  expect(host.querySelector('input[type=file]')).toBeNull();
  await render(elevenLabs);
  expect(row('Shared clone').querySelector('[aria-label="settings.more"]')).toBeNull();
  expect(row('Saved library voice').querySelector('[aria-label="settings.more"]')).toBeNull();
  expect(button('settings.serverConfig.useForNarration', row('Saved library voice')).disabled).toBe(
    false,
  );
  fetchRequest.mockResolvedValueOnce(Response.json({ voiceId: id, registered: true }));
  duration = 2;
  await createVoice();
  await waitForUI(() => row(friendlyName));
  const wire = JSON.parse(String(fetchRequest.mock.calls[0]?.[1]?.body));
  expect(wire).toMatchObject({
    provider: elevenLabs.registryId,
    service: elevenLabs.alias,
    expectedSeq: 1,
  });
  await click('settings.serverConfig.useForNarration', row(friendlyName));
  expect(useSettingsStore.getState().ttsVoice).toBe(id);
  account.canDeleteRemote = false;
  await render(elevenLabs);
  const menu = await openVoiceMenu(row(friendlyName));
  expect(menu.textContent).toContain(unsaveLabel);
  expect(menu.textContent).not.toContain('settings.accountVoiceDeleteRemote');
  await act(async () => menu.querySelector<HTMLElement>('[role=menuitem]')!.click());
  await waitForUI(() => row('Account name'));
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  account.canDeleteRemote = true;
  await render(elevenLabs);
  const deleteRemote = 'settings.accountVoiceDeleteRemote ElevenLabs';
  await chooseVoiceAction(deleteRemote, row('Account name'));
  expect(dialog().textContent).toContain('Account name');
  fetchRequest.mockResolvedValueOnce(Response.json({ voiceId }));
  await click(deleteRemote, dialog());
  await waitForUI(() => expect(fetchRequest).toHaveBeenCalledTimes(2));
  const [path, init] = fetchRequest.mock.calls[1]!;
  expect(path).toBe(`/api/v1/voices/${id}/delete`);
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    provider: elevenLabs.registryId,
    kind: 'clone',
  });
});

it.each([
  { source: 'workspace', configuredVoices: undefined, discoverable: true },
  {
    source: 'workspace',
    configuredVoices: [{ id: 'allowed', name: 'Allowed narrator' }],
    discoverable: false,
  },
  { source: 'deployment', configuredVoices: undefined, discoverable: false },
] as const)(
  'provides a recovery path after verification (source=$source discoverable=$discoverable)',
  async ({ source, configuredVoices, discoverable }) => {
    const pending = 'unverifiedVoiceId';
    fetchRequest.mockResolvedValueOnce(
      Response.json({ registered: false, requiresVerification: true, voiceId: pending }),
    );
    await render({
      ...elevenLabs,
      source,
      configuredVoices: configuredVoices ? [...configuredVoices] : undefined,
    });
    await createVoice();
    await waitForUI(() =>
      expect(host.textContent).toContain('settings.elevenLabsVoiceVerification'),
    );
    expect(host.querySelector('code')?.textContent).toBe(pending);
    expect(button('settings.voxcpmAddClone').disabled).toBe(true);
    expect(await db.voiceProfiles.count()).toBe(0);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    if (discoverable) {
      expect(host.textContent).not.toContain('settings.elevenLabsVerifiedVoiceCatalogue');
      await click('settings.usage.refresh');
      expect(account.refresh).toHaveBeenCalled();
    } else {
      expect(host.textContent).toContain('settings.elevenLabsVerifiedVoiceCatalogue');
      expect(host.textContent).not.toContain('settings.usage.refresh');
    }
  },
);

it.each(['workspace', 'deployment'] as const)(
  'explains catalogue enrollment in advance and respects %s deletion authority for a local ElevenLabs clone',
  async (source) => {
    const configuredVoices = [{ id: 'allowed', name: 'Allowed narrator' }];
    await render({ ...elevenLabs, source, configuredVoices });
    expect(host.textContent).toContain('settings.elevenLabsVoiceCatalogueHint');
    fetchRequest.mockResolvedValueOnce(Response.json({ voiceId: 'own-clone', registered: true }));
    await createVoice();
    await waitForUI(() => row(friendlyName));
    const saved = row(friendlyName);
    expect(saved.textContent).toContain('own-clone');
    expect(button('settings.serverConfig.useForNarration', saved).disabled).toBe(true);
    expect(button('settings.voxcpmPreviewVoice', saved).disabled).toBe(true);
    const menu = await openVoiceMenu(saved);
    expect(menu.textContent).toContain(unsaveLabel);
    if (source === 'deployment') {
      expect(menu.textContent).not.toContain('settings.accountVoiceDeleteRemote');
      return;
    }
    const remove = [...menu.querySelectorAll<HTMLElement>('[role=menuitem]')].find(
      (item) => item.textContent === 'settings.accountVoiceDeleteRemote ElevenLabs',
    );
    expect(remove).toBeDefined();
    await act(async () => remove!.click());
    fetchRequest.mockResolvedValueOnce(Response.json({ voiceId }));
    await click('settings.accountVoiceDeleteRemote ElevenLabs', dialog());
    await waitForUI(() => expect(host.textContent).not.toContain(friendlyName));
    expect(fetchRequest.mock.calls[1]?.[1]?.method).toBe('POST');
  },
);

it('does not offer to re-enroll a created ElevenLabs voice when saving locally fails', async () => {
  await render(elevenLabs);
  const put = vi
    .spyOn(db.voiceProfiles, 'put')
    .mockRejectedValueOnce(new Error('Storage unavailable'));
  fetchRequest.mockResolvedValueOnce(Response.json({ voiceId: 'created-voice', registered: true }));
  await createVoice();
  await waitForUI(() =>
    expect(host.querySelector('[role=alert]')?.textContent).toContain(
      'settings.voxcpmCloneSaveFailed',
    ),
  );
  expect(put).toHaveBeenCalled();
  expect(button('settings.voxcpmAddClone').disabled).toBe(true);
  expect(account.refresh).toHaveBeenCalled();
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});
