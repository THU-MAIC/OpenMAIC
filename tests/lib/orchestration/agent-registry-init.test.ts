// @vitest-environment jsdom

/** The page's agents follow what changes elsewhere, once they could be read. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface Handlers {
  onCaughtUp?: () => void;
  onChange: (resource: { type: string; id: string }) => void;
}
const watches = vi.hoisted(() => [] as { handlers: Handlers; close: () => void }[]);
vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (handlers: Handlers) => {
    const watch = { handlers, close: vi.fn() };
    watches.push(watch);
    return watch;
  },
}));
vi.mock('@/lib/legacy-browser-import/agents-import', () => ({
  runAgentsImport: async () => ({ outcome: 'none', imported: 0, pending: [] }),
}));

import { AgentRegistryInit } from '@/components/agent-registry-init';
import {
  resetAgentRegistryLoadForTests,
  useAgentRegistry,
} from '@/lib/orchestration/registry/store';

const agent = (id: string) => ({
  ...{ id, name: id, role: 'student', persona: 'p', avatar: 'a', color: '#000' },
  ...{ allowedActions: [], priority: 5, isDefault: false, createdAt: 1, updatedAt: 1 },
});
const listing = (...ids: string[]) => Response.json({ agents: ids.map(agent) });
const refused = () => Response.json({ error: { code: 'X', message: 'x' } }, { status: 503 });
const customIds = () =>
  useAgentRegistry
    .getState()
    .listAgents()
    .filter(({ isDefault }) => !isDefault)
    .map(({ id }) => id);

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetAgentRegistryLoadForTests();
  useAgentRegistry.setState({ customAgentsLoaded: false });
  watches.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = () => act(async () => root.render(createElement(AgentRegistryInit)));

it('reads the agents again when one changes, and keeps them when that fails', async () => {
  fetchMock.mockResolvedValueOnce(listing('tutor'));
  await mount();
  await vi.waitFor(() => expect(watches).toHaveLength(1));
  const { handlers } = watches[0]!;

  handlers.onChange({ type: 'course', id: 'c' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockResolvedValueOnce(listing('tutor', 'buddy'));
  handlers.onChange({ type: 'agent', id: 'buddy' });
  await vi.waitFor(() => expect(customIds()).toEqual(['tutor', 'buddy']));

  fetchMock.mockResolvedValueOnce(refused());
  handlers.onChange({ type: 'agent', id: 'buddy' });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  expect(customIds()).toEqual(['tutor', 'buddy']);

  await act(async () => root.unmount());
  expect(watches[0]!.close).toHaveBeenCalledOnce();
});

it('opens no stream for a page whose agents could not be read', async () => {
  fetchMock.mockResolvedValue(refused());
  await mount();
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
  expect(watches).toEqual([]);
  await act(async () => root.unmount());
});
