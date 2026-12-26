// @vitest-environment jsdom
/**
 * The learner's profile and settings between browsers and the server: the real
 * stores and the real client over a server kept in this file. A "browser" is
 * one localStorage, a "tab" is one set of modules over it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Preferences, Profile } from '@/runtime/contract/generated/sdk';

type Resource = 'profile' | 'preferences';
interface Row {
  seq: number;
  values: Record<string, unknown>;
}
interface Write {
  resource: Resource;
  owner: string;
  key: string;
  body: Record<string, unknown>;
}

/** What the notification stream of every open tab is told with. */
type Handlers = {
  onCaughtUp: () => void;
  onChange: (resource: { type: string; id: string }, seq: number) => void;
};

interface FakeServer {
  rows: Map<string, Row>;
  receipts: Map<string, object>;
  writes: Write[];
  /** Whom the browser's cookie names. */
  owner: string;
  shared: boolean;
  down: boolean;
  /** Apply the next save, but lose its answer. */
  loseAnswer: boolean;
  refusing?: { status: number; code: string };
  streams: Set<Handlers>;
  row(resource: Resource, owner?: string): Row;
  save(resource: Resource, change: Record<string, unknown>, owner?: string): void;
}

const server: FakeServer = {
  rows: new Map(),
  receipts: new Map(),
  writes: [],
  owner: 'ada',
  shared: false,
  down: false,
  loseAnswer: false,
  streams: new Set(),
  row(resource, owner = server.owner): Row {
    const id = `${owner}/${resource}`;
    if (!server.rows.has(id)) server.rows.set(id, { seq: 0, values: {} });
    return server.rows.get(id)!;
  },
  save(resource, change, owner = server.owner) {
    const row = server.row(resource, owner);
    row.seq += 1;
    row.values = Object.fromEntries(
      Object.entries({ ...row.values, ...change }).filter(([, value]) => value !== null),
    );
    for (const stream of server.streams) stream.onChange({ type: resource, id: resource }, row.seq);
  },
};

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const refuse = (status: number, code: string) =>
  answer(status, { error: { code, message: code }, requestId: 'r' });

async function serverFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (server.down) throw new TypeError('Failed to fetch');
  const path = new URL(String(input), 'http://localhost').pathname;
  const [, resource, update] = /^\/api\/v1\/(profile|preferences)(\/update)?$/.exec(
    path,
  ) as unknown as [string, Resource, string | undefined];
  if (server.shared) return refuse(404, 'NOT_FOUND');
  const row = server.row(resource);
  if (!update) {
    const empty = resource === 'profile' ? { nickname: '', avatar: '', bio: '' } : {};
    return answer(200, { ...empty, ...row.values, seq: row.seq });
  }
  const key = new Headers(init?.headers).get('idempotency-key')!;
  const { expectedSeq, ...change } = JSON.parse(String(init?.body));
  server.writes.push({
    resource,
    owner: server.owner,
    key,
    body: JSON.parse(String(init?.body)),
  });
  if (server.refusing) return refuse(server.refusing.status, server.refusing.code);
  const known = server.receipts.get(key);
  if (known) return answer(200, { ...known, duplicate: true });
  if (expectedSeq !== undefined && expectedSeq !== row.seq) return refuse(409, 'CONFLICT');
  const receipt = {
    idempotencyKey: key,
    duplicate: false,
    resource: { type: resource, id: resource },
    seq: row.seq + 1,
  };
  server.receipts.set(key, receipt);
  server.save(resource, change);
  if (server.loseAnswer) {
    server.loseAnswer = false;
    throw new TypeError('Failed to fetch');
  }
  return answer(200, receipt);
}

const stops: (() => void)[] = [];

/** Open a tab on the browser as it is, and let it settle. */
async function openTab() {
  vi.resetModules();
  vi.doMock('@/lib/device-storage/owner-key', () => ({
    deviceOwnerKey: async () => {
      if (server.down) throw new TypeError('Failed to fetch');
      return `digest-of-${server.owner}`;
    },
    knownDeviceOwnerKey: () => `digest-of-${server.owner}`,
  }));
  vi.doMock('@/lib/owner-notifications-client', () => ({
    watchOwnerNotifications: (handlers: Handlers) => {
      server.streams.add(handlers);
      return { live: () => true, close: () => void server.streams.delete(handlers) };
    },
  }));
  const { useUserProfileStore, AVATAR_OPTIONS } = await import('@/lib/store/user-profile');
  const { useSettingsStore } = await import('@/lib/store/settings');
  const { useAgentRegistry } = await import('@/lib/orchestration/registry/store');
  const { followOwnerSettings } = await import('@/lib/owner-settings');
  await vi.waitFor(() => {
    expect(useUserProfileStore.persist.hasHydrated()).toBe(true);
    expect(useSettingsStore.persist.hasHydrated()).toBe(true);
  });
  const unsaved = new Set<Resource>();
  const stop = followOwnerSettings((resource, isUnsaved) => {
    if (isUnsaved) unsaved.add(resource);
    else unsaved.delete(resource);
  });
  stops.push(stop);
  await settle();
  return {
    profile: () => useUserProfileStore.getState(),
    settings: () => useSettingsStore.getState(),
    registry: () => useAgentRegistry.getState(),
    agentsLoaded: () => useAgentRegistry.setState({ customAgentsLoaded: true }),
    unsaved,
    stop,
    AVATAR_OPTIONS,
  };
}

/** Let timers and requests go on for `ms`; the default is past the delay of a change. */
const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

const stored = (resource: Resource, owner?: string) => server.row(resource, owner);
const writesOf = (resource: Resource) => server.writes.filter((w) => w.resource === resource);

/** What the browser keeps from before this version, or from an earlier visit. */
function keep(name: 'user-profile-storage' | 'settings-storage', state: object) {
  const version = name === 'settings-storage' ? 7 : 0;
  localStorage.setItem(`maic:account:${name}`, JSON.stringify({ state, version }));
}

const agent = (id: string) => ({ id, name: id, role: 'student', isGenerated: true });
type Tab = Awaited<ReturnType<typeof openTab>>;

/** What opening a course with agents of its own does to the selection. */
function openCourse(tab: Tab, presetChoice: string[] = []) {
  for (const id of ['gen-1', 'gen-2']) tab.registry().addAgent(agent(id) as never);
  tab.settings().setAgentMode('auto');
  tab.settings().setSelectedAgentIds(['gen-1', 'gen-2']);
  tab.settings().setAgentSelectionIsUserSet(false);
  tab.settings().setPresetAgentChoice(presetChoice);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal('fetch', serverFetch);
  localStorage.clear();
  server.rows.clear();
  server.receipts.clear();
  server.writes = [];
  server.streams.clear();
  Object.assign(server, {
    owner: 'ada',
    shared: false,
    down: false,
    loseAnswer: false,
    refusing: undefined,
  });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the first visit', () => {
  it('saves nothing while everything is at its default', async () => {
    const tab = await openTab();
    await settle(5_000);
    expect(server.writes).toEqual([]);
    expect(tab.profile().avatar).toBe(tab.AVATAR_OPTIONS[0]);
  });

  it('uploads what this browser had once, for a server that has none', async () => {
    keep('user-profile-storage', { nickname: 'Ada', bio: 'Grade 8', avatar: '/avatars/user.png' });
    keep('settings-storage', {
      playbackSpeed: 1.5,
      ttsVolume: 0.2,
      sidebarWidth: 300,
      ttsVoice: 'nova',
      ttsVoiceProviderId: 'openai-tts',
      agentVoiceOverrides: { 'default-1': { providerId: 'openai-tts', voiceId: 'echo' } },
    });
    const tab = await openTab();
    expect(writesOf('profile').map(({ body }) => body)).toEqual([
      { expectedSeq: 0, nickname: 'Ada', bio: 'Grade 8' },
    ]);
    // Volume and layout are this device's.
    expect(writesOf('preferences').map(({ body }) => body)).toEqual([
      {
        expectedSeq: 0,
        playbackSpeed: 1.5,
        voice: { providerId: 'openai-tts', voiceId: 'nova' },
        agentVoices: [{ agentId: 'default-1', providerId: 'openai-tts', voiceId: 'echo' }],
      },
    ]);
    tab.stop();
    await openTab();
    expect(server.writes).toHaveLength(2);
  });

  it('takes the values of the server over its own', async () => {
    server.save('profile', { nickname: 'Server' });
    server.save('preferences', { playbackSpeed: 2, agentMode: 'preset', agentIds: ['default-2'] });
    keep('user-profile-storage', { nickname: 'Browser', bio: 'Old', avatar: '/avatars/user.png' });
    keep('settings-storage', { playbackSpeed: 1.25, ttsSpeed: 1.4, ttsVolume: 0.2 });
    const tab = await openTab();
    expect(tab.profile()).toMatchObject({ nickname: 'Server', bio: '' });
    expect(tab.settings()).toMatchObject({
      playbackSpeed: 2,
      ttsSpeed: 1,
      ttsVolume: 0.2,
      agentMode: 'preset',
      selectedAgentIds: ['default-2'],
      agentSelectionIsUserSet: true,
    });
    expect(server.writes).toEqual([]);
  });

  it('takes those of a device that uploaded first', async () => {
    keep('user-profile-storage', { nickname: 'Browser', bio: '', avatar: '/avatars/user.png' });
    // Between this browser's read and its upload.
    const row = vi.spyOn(server, 'row').mockImplementationOnce(() => ({ seq: 0, values: {} }));
    server.rows.set('ada/profile', { seq: 1, values: { nickname: 'Phone' } });
    const tab = await openTab();
    row.mockRestore();
    expect(writesOf('profile')).toHaveLength(1);
    expect(tab.profile().nickname).toBe('Phone');
    expect(stored('profile').values).toEqual({ nickname: 'Phone' });
  });
});

describe('a first upload that failed', () => {
  it('gives way to what another device saved meanwhile', async () => {
    keep('user-profile-storage', { nickname: 'Browser', bio: '', avatar: '/avatars/user.png' });
    server.refusing = { status: 400, code: 'INVALID_REQUEST' };
    const tab = await openTab();
    expect([...tab.unsaved]).toEqual(['profile']);
    server.refusing = undefined;
    server.save('profile', { nickname: 'Phone' });
    await settle(5_000);
    expect(tab.profile().nickname).toBe('Phone');
    expect(stored('profile')).toEqual({ seq: 1, values: { nickname: 'Phone' } });
  });
});

describe('a change', () => {
  it('is saved once typing settles, with only the fields that changed', async () => {
    const tab = await openTab();
    tab.profile().setBio('G');
    await settle(200);
    tab.profile().setBio('Gr');
    await settle(200);
    expect(server.writes).toEqual([]);
    await settle();
    tab.settings().setTTSSpeed(1.2);
    tab.settings().setTTSVolume(0.5);
    tab.settings().setSidebarWidth(280);
    await settle();
    expect(server.writes.map(({ body }) => body)).toEqual([
      { expectedSeq: 0, bio: 'Gr' },
      { expectedSeq: 0, speechSpeed: 1.2 },
    ]);
    tab.settings().setTTSSpeed(1);
    await settle();
    expect(server.writes.at(-1)!.body).toEqual({ speechSpeed: 1 });
  });

  it('that removes the voice reaches the other devices', async () => {
    const [one, two] = [await openTab(), await openTab()];
    one.settings().setTTSVoice('nova', 'openai-tts');
    await settle();
    expect(two.settings()).toMatchObject({ ttsVoice: 'nova', ttsVoiceProviderId: 'openai-tts' });

    // As deleting the voice in the settings does.
    one.settings().setTTSVoice('', 'openai-tts');
    await settle();
    expect(writesOf('preferences').map(({ body }) => body)).toEqual([
      { expectedSeq: 0, voice: { providerId: 'openai-tts', voiceId: 'nova' } },
      { voice: null },
    ]);
    expect(stored('preferences').values).toEqual({});
    expect(two.settings()).toMatchObject({ ttsVoice: 'default', ttsVoiceProviderId: '' });

    // Nobody sends it again, nor does a page that is opened later.
    one.stop();
    await openTab();
    await settle(5_000);
    expect(server.writes).toHaveLength(2);
  });

  it('that removes a voice the server never had is not sent', async () => {
    const tab = await openTab();
    tab.settings().setTTSVoice('', 'openai-tts');
    await settle(5_000);
    expect(server.writes).toEqual([]);
  });

  it('is sent again with its key when the answer is lost', async () => {
    const tab = await openTab();
    server.loseAnswer = true;
    tab.profile().setNickname('Ada');
    await settle(3_000);
    const [first, again, ...more] = writesOf('profile');
    expect(again).toEqual(first);
    expect(more).toEqual([]);
    expect(stored('profile')).toEqual({ seq: 1, values: { nickname: 'Ada' } });
    tab.profile().setNickname('Grace');
    await settle();
    expect(writesOf('profile').at(-1)!.key).not.toBe(first.key);
  });

  it('keeps the fields of another device that it did not touch', async () => {
    const tab = await openTab();
    tab.profile().setNickname('Ada');
    // The other device saves while this one waits, and nothing is announced.
    server.streams.clear();
    server.save('profile', { nickname: 'Phone', bio: 'From the phone' });
    await settle(2_000);
    expect(stored('profile')).toEqual({
      seq: 2,
      values: { nickname: 'Ada', bio: 'From the phone' },
    });
    expect(tab.profile()).toMatchObject({ nickname: 'Ada', bio: 'From the phone' });
  });

  it('that is refused stays, is named, and is tried again', async () => {
    const tab = await openTab();
    server.refusing = { status: 400, code: 'INVALID_REQUEST' };
    tab.profile().setNickname('Ada');
    await settle(5_000);
    expect(writesOf('profile')).toHaveLength(1);
    expect([...tab.unsaved]).toEqual(['profile']);
    expect(tab.profile().nickname).toBe('Ada');
    server.refusing = undefined;
    tab.profile().setBio('Grade 8');
    await settle();
    expect(stored('profile').values).toEqual({ nickname: 'Ada', bio: 'Grade 8' });
    expect([...tab.unsaved]).toEqual([]);
  });
});

describe('two tabs', () => {
  it('follow each other, except for a field that is being edited', async () => {
    const [one, two] = [await openTab(), await openTab()];
    one.profile().setNickname('Ada');
    one.settings().setPlaybackSpeed(2);
    await settle();
    expect(two.profile().nickname).toBe('Ada');
    expect(two.settings().playbackSpeed).toBe(2);

    one.profile().setBio('One');
    await settle(300);
    two.profile().setBio('Two, still typing');
    await settle(300);
    expect(stored('profile').values.bio).toBe('One');
    expect(two.profile().bio).toBe('Two, still typing');
    await settle(2_000);
    expect(stored('profile').values).toMatchObject({ nickname: 'Ada', bio: 'Two, still typing' });
    expect(one.profile().bio).toBe('Two, still typing');
  });
});

describe('a change of owner', () => {
  it('shows, uploads and keeps nothing of the previous one', async () => {
    const tab = await openTab();
    tab.profile().setNickname('Ada');
    tab.settings().setAutoPlayLecture(true);
    tab.settings().setTTSVolume(0.3);
    await settle();
    tab.profile().setBio('Not saved yet');
    server.owner = 'grace';
    window.dispatchEvent(new Event('auth-change'));
    expect(tab.profile()).toMatchObject({ nickname: '', bio: '' });
    expect(tab.settings()).toMatchObject({ autoPlayLecture: false, ttsVolume: 0.3 });
    const before = server.writes.length;
    await settle(5_000);
    expect(server.writes).toHaveLength(before);
    expect(stored('profile', 'grace').seq).toBe(0);
    for (const kept of Object.values({ ...localStorage })) expect(kept).not.toContain('Ada');
    expect(stored('profile', 'ada').values).toEqual({ nickname: 'Ada' });
  });

  it('is noticed by the next page as well', async () => {
    const tab = await openTab();
    tab.profile().setNickname('Ada');
    tab.settings().setTTSSpeed(1.5);
    await settle();
    tab.stop();
    server.owner = 'grace';
    server.save('preferences', { reviewOutline: true });
    const writes = server.writes.length;
    const next = await openTab();
    await settle(5_000);
    expect(next.profile().nickname).toBe('');
    expect(next.settings()).toMatchObject({ ttsSpeed: 1, reviewOutlineEnabled: true });
    expect(server.writes).toHaveLength(writes);
  });
});

it('keeps everything in the browser for a shared owner', async () => {
  server.shared = true;
  keep('user-profile-storage', { nickname: 'Ada', bio: '', avatar: '/avatars/user.png' });
  const tab = await openTab();
  tab.settings().setTTSSpeed(1.5);
  await settle(5_000);
  expect(server.writes).toEqual([]);
  expect(server.streams.size).toBe(0);
  expect([...tab.unsaved]).toEqual([]);
  tab.stop();
  const next = await openTab();
  expect(next.profile().nickname).toBe('Ada');
  expect(next.settings().ttsSpeed).toBe(1.5);
});

describe('while the server is away', () => {
  it('works on, says that a change is not saved, and saves it later', async () => {
    const tab = await openTab();
    tab.profile().setBio('Before');
    await settle();
    server.down = true;
    tab.profile().setNickname('Ada');
    await settle(10_000);
    expect(tab.profile().nickname).toBe('Ada');
    expect([...tab.unsaved]).toEqual(['profile']);
    tab.stop();

    // Also after a reload, over what another device saved meanwhile.
    const reloaded = await openTab();
    expect(reloaded.profile()).toMatchObject({ nickname: 'Ada', bio: 'Before' });
    server.save('profile', { bio: 'From the phone' });
    server.down = false;
    await settle(70_000);
    expect(stored('profile').values).toEqual({ nickname: 'Ada', bio: 'From the phone' });
    expect(reloaded.profile().bio).toBe('From the phone');
    expect([...reloaded.unsaved]).toEqual([]);
  });

  it('tells nothing of a passing failure', async () => {
    const tab = await openTab();
    server.down = true;
    tab.profile().setNickname('Ada');
    await settle(1_200);
    server.down = false;
    await settle(5_000);
    expect([...tab.unsaved]).toEqual([]);
    expect(stored('profile').values).toEqual({ nickname: 'Ada' });
  });
});

describe('the agents', () => {
  const saved = () => {
    const { agentMode, agentIds } = stored('preferences').values as Preferences;
    return { agentMode, agentIds };
  };

  it('of a course are never saved', async () => {
    const tab = await openTab();
    openCourse(tab);
    tab.settings().setTTSSpeed(1.5);
    await settle();
    expect(stored('preferences').values).toEqual({ speechSpeed: 1.5 });
    // Nor when the learner narrows them: the mode is the choice.
    tab.settings().setAgentSelectionIsUserSet(true);
    tab.settings().setSelectedAgentIds(['gen-1']);
    await settle();
    expect(saved()).toEqual({ agentMode: 'auto', agentIds: undefined });
  });

  it('of a course are not saved by a page that does not know them either', async () => {
    keep('settings-storage', {
      agentMode: 'preset',
      selectedAgentIds: ['default-1', 'gen-9', 'mine'],
      agentSelectionIsUserSet: true,
    });
    const tab = await openTab();
    // The learner's own agents are not read yet: which one is theirs is not known.
    expect(server.writes).toEqual([]);
    const { registry } = tab;
    await registry().addAgent({ ...agent('mine'), isGenerated: true } as never);
    registry().agents.mine.isGenerated = false;
    tab.agentsLoaded();
    await settle();
    expect(saved()).toEqual({ agentMode: 'preset', agentIds: ['default-1', 'mine'] });
  });

  it('the user chose are saved, also while those of a course stand in', async () => {
    const tab = await openTab();
    tab.settings().setAgentSelectionIsUserSet(true);
    tab.settings().setAgentMode('preset');
    tab.settings().setSelectedAgentIds(['default-1', 'default-4']);
    await settle();
    const choice = { agentMode: 'preset', agentIds: ['default-1', 'default-4'] };
    expect(saved()).toEqual(choice);
    openCourse(tab, ['default-1', 'default-4']);
    await settle();
    expect(writesOf('preferences')).toHaveLength(1);

    // Another device's choice is kept for later; the course goes on with its own.
    server.save('preferences', { agentIds: ['default-2'] });
    await settle();
    expect(tab.settings()).toMatchObject({
      agentMode: 'auto',
      selectedAgentIds: ['gen-1', 'gen-2'],
      agentSelectionIsUserSet: false,
      presetAgentChoice: ['default-2'],
    });
    expect(writesOf('preferences')).toHaveLength(1);
  });
});

it('repeats what the server has without a change of its own', async () => {
  // Every value a device can save has to read back as the same one here.
  const preferences: Omit<Preferences, 'seq'> = {
    voice: { providerId: 'openai-tts', modelId: 'tts-1', voiceId: 'nova' },
    speechSpeed: 0.75,
    speechInputLanguage: 'zh',
    reviewOutline: true,
    autoConfirmAnswer: false,
    autoPlayLecture: true,
    playbackSpeed: 1.8,
    agentMode: 'preset',
    autoAgentCount: 5,
    agentVoices: [
      { agentId: 'b', providerId: 'p', voiceId: 'v' },
      { agentId: 'a', providerId: 'p', modelId: 'm', voiceId: 'v' },
    ],
  };
  const profile: Omit<Profile, 'seq'> = { nickname: 'Ada', bio: 'Hi', avatar: '/avatars/user.png' };
  server.save('preferences', preferences);
  server.save('profile', profile);
  const tab = await openTab();
  await settle(5_000);
  expect(server.writes).toEqual([]);
  expect(tab.settings()).toMatchObject({
    ttsVoice: 'nova',
    playbackSpeed: 2,
    selectedAgentIds: ['default-1', 'default-2', 'default-3'],
    agentVoiceOverrides: { a: { providerId: 'p', modelId: 'm', voiceId: 'v' } },
  });
});
