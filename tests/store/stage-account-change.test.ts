// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Somebody signs in or out without leaving the page (`auth-change`): what the
 * open course holds of the learner before is neither shown to the next one nor
 * saved in their name.
 */
const { save } = vi.hoisted(() => ({ save: vi.fn() }));

vi.mock('@/lib/utils/stage-storage', () => ({
  saveStageDataIncremental: (...args: unknown[]) => save(...args),
}));

import '@/lib/persistence/bootstrap';
import { getActionResumeStorageKey } from '@/lib/playback/action-resume';
import { getLearnerKey, learnerTurn } from '@/lib/runtime/learner-key';
import { useCanvasStore } from '@/lib/store/canvas';
import { flushStageSave, useStageStore } from '@/lib/store/stage';
import type { ChatSession } from '@/lib/types/chat';
import type { Scene } from '@/lib/types/stage';
import { isStageWriteStale, stageDeletionEpoch } from '@/lib/utils/deleted-stages';

let account = 'anon:1';
vi.stubGlobal('fetch', async () => Response.json({ learnerKey: account }));

const id = 'course-1';
const chat = { id: 'chat-1', messages: [] } as unknown as ChatSession;
const change = (next: string) => {
  account = next;
  window.dispatchEvent(new Event('auth-change'));
};

beforeEach(() => {
  change('anon:1');
  save.mockReset().mockResolvedValue({ failedChanges: [] });
  useStageStore.setState({
    stage: { id, name: 'Course', createdAt: 1, updatedAt: 1 },
    scenes: [{ id: 's1', stageId: id, title: 'One', order: 0 } as Scene],
    currentSceneId: 's1',
  });
});

describe('an account change on an open course', () => {
  it('asks again whose progress it is', async () => {
    const turn = learnerTurn();
    await expect(getLearnerKey()).resolves.toBe('anon:1');
    change('user:2');
    await expect(getLearnerKey()).resolves.toBe('user:2');
    change('anon:3');
    await expect(getLearnerKey()).resolves.toBe('anon:3');
    expect(learnerTurn()).toBe(turn + 2);
  });

  it('leaves the course, its board and what was not saved yet behind', async () => {
    useStageStore.getState().setChats([chat]);
    window.sessionStorage.setItem('other', 'kept');
    window.sessionStorage.setItem(getActionResumeStorageKey(id), '{}');
    useCanvasStore
      .getState()
      .setRuntimeWhiteboardProjection({ stageId: id, lastSeq: 3, whiteboard: null });
    change('user:2');
    expect(useStageStore.getState()).toMatchObject({ stage: null, scenes: [], chats: [] });
    expect(useCanvasStore.getState().runtimeWhiteboardProjection).toBeNull();
    expect(Object.keys(window.sessionStorage)).toEqual(['other']);
    await flushStageSave();
    expect(save).not.toHaveBeenCalled();
  });

  it('stops a save that is under way, and lets the next person save', async () => {
    const before = stageDeletionEpoch(id);
    change('user:2');
    expect(isStageWriteStale(id, before)).toBe(true);
    expect(isStageWriteStale(id, stageDeletionEpoch(id))).toBe(false);
  });
});
