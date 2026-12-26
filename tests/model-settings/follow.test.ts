// @vitest-environment jsdom
/** Which changes the page's model settings follow, and when. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createModelSettingsClient } from '@/lib/model-settings/client';
import { followModelSettings } from '@/lib/model-settings/follow';
import type { watchOwnerNotifications } from '@/lib/owner-notifications-client';

import { modelSettingsAnswer } from '../helpers/model-settings-view';
import { makeView } from './fixtures';

type Listeners = Parameters<typeof watchOwnerNotifications>[0];

let visibility: DocumentVisibilityState;
let seq: number;
let open: Listeners[];
let stop: () => void;

const fetchImpl = vi.fn(async () =>
  Response.json(modelSettingsAnswer(makeView({ revision: seq }))),
);
const watch = ((listeners: Listeners) => {
  open.push(listeners);
  return { close: () => void open.splice(open.indexOf(listeners), 1) };
}) as typeof watchOwnerNotifications;

const show = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
};
const changed = (type: string, at: number) => open[0]!.onChange!({ type, id: type } as never, at);

beforeEach(() => {
  visibility = 'visible';
  seq = 1;
  open = [];
  fetchImpl.mockClear();
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
});

it('holds a stream only while the page is visible and shows settings', async () => {
  const client = createModelSettingsClient(fetchImpl);
  stop = followModelSettings(client, watch);
  expect(open).toHaveLength(0);
  await client.load();
  expect(open).toHaveLength(1);
  show('hidden');
  expect(open).toHaveLength(0);
  show('visible');
  expect(open).toHaveLength(1);
  client.adopt(null);
  expect(open).toHaveLength(0);
  await client.load();
  stop();
  expect(open).toHaveLength(0);
});

it('reads what another tab changed, and nothing for its own change or another resource', async () => {
  const client = createModelSettingsClient(fetchImpl);
  stop = followModelSettings(client, watch);
  await client.load();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  changed('model-settings', 1);
  changed('courses', 9);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  seq = 2;
  changed('model-settings', 2);
  await vi.waitFor(() => expect(client.getState().view?.revision).toBe(2));
  // What it missed while the stream was away.
  seq = 3;
  open[0]!.onCaughtUp!();
  await vi.waitFor(() => expect(client.getState().view?.revision).toBe(3));
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
