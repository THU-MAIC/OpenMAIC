// @vitest-environment jsdom

import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StageMetaResult } from '@/lib/classroom/stage-meta-client';

const { fetchStageMetaMock } = vi.hoisted(() => ({
  fetchStageMetaMock: vi.fn<(stageId: string) => Promise<StageMetaResult>>(),
}));

vi.mock('@/lib/classroom/stage-meta-client', () => ({
  fetchStageMeta: (stageId: string) => fetchStageMetaMock(stageId),
}));

import { resetGenerationPermissionsForTests } from '@/lib/classroom/generation-permission';
import { resetStageOwnershipSignals } from '@/lib/classroom/stage-ownership-signal';
import { useClassroomSession } from '@/lib/classroom/use-classroom-session';
import { useStageStore } from '@/lib/store/stage';
import type { Stage } from '@/lib/types/stage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ObservedSession {
  checkingAccess: boolean;
  mayGenerate: boolean;
  refreshOwnership: (isCurrent: () => boolean) => void;
}

let latest: ObservedSession | null = null;
let root: ReturnType<typeof createRoot> | null = null;

function Harness({
  classroomId,
  variant,
  onSession,
}: {
  classroomId: string;
  variant: 'page' | 'pane';
  onSession: (session: ObservedSession) => void;
}) {
  const session = useClassroomSession({ classroomId, variant });
  useEffect(() => {
    onSession(session);
  }, [onSession, session]);
  return null;
}

async function mountSession(classroomId = 'course-1', variant: 'page' | 'pane' = 'page') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onSession = (session: ObservedSession) => {
    latest = session;
  };
  await act(async () => {
    root?.render(createElement(Harness, { classroomId, variant, onSession }));
  });
}

function found(isOwner: boolean): StageMetaResult {
  return {
    outcome: 'found',
    meta: { isOwner, isPublic: true, publishedAt: 1, generationComplete: true },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchStageMetaMock.mockReset();
  resetGenerationPermissionsForTests();
  resetStageOwnershipSignals();
  useStageStore.getState().clearStore();
  useStageStore.setState({
    stage: { id: 'course-1', name: 'Course', createdAt: 1, updatedAt: 1 } as Stage,
    isOwner: true,
    readOnly: false,
  });
  latest = null;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  useStageStore.getState().clearStore();
  resetGenerationPermissionsForTests();
  resetStageOwnershipSignals();
  vi.useRealTimers();
});

describe('useClassroomSession fail-closed ownership checks', () => {
  it('fails closed to read-only when stage-meta is unavailable and restores editability on owner retry', async () => {
    fetchStageMetaMock
      .mockResolvedValueOnce({ outcome: 'unavailable' })
      .mockResolvedValueOnce(found(true));

    await mountSession('course-1');
    expect(latest?.checkingAccess).toBe(true);

    await act(async () => {
      latest?.refreshOwnership(() => true);
      await Promise.resolve();
    });

    // First attempt failed: checkingAccess releases in read-only mode so playback cannot write.
    expect(latest?.checkingAccess).toBe(false);
    expect(useStageStore.getState().isOwner).toBe(false);
    expect(useStageStore.getState().readOnly).toBe(true);
    expect(latest?.mayGenerate).toBe(false);

    // Retry succeeds and confirms ownership: editability and generation are restored.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(fetchStageMetaMock).toHaveBeenCalledTimes(2);
    expect(useStageStore.getState().isOwner).toBe(true);
    expect(useStageStore.getState().readOnly).toBe(false);
    expect(latest?.mayGenerate).toBe(true);
  });

  it('fails closed to read-only when fetchStageMeta throws and restores editability on owner retry', async () => {
    fetchStageMetaMock
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(found(true));

    await mountSession('course-1');
    await act(async () => {
      latest?.refreshOwnership(() => true);
      await Promise.resolve();
    });

    expect(latest?.checkingAccess).toBe(false);
    expect(useStageStore.getState().isOwner).toBe(false);
    expect(useStageStore.getState().readOnly).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(fetchStageMetaMock).toHaveBeenCalledTimes(2);
    expect(useStageStore.getState().isOwner).toBe(true);
    expect(useStageStore.getState().readOnly).toBe(false);
    expect(latest?.mayGenerate).toBe(true);
  });

  it('keeps default editable access when stage-meta returns absent (no server persistence)', async () => {
    fetchStageMetaMock.mockResolvedValueOnce({ outcome: 'absent' });

    await mountSession('course-1');
    await act(async () => {
      latest?.refreshOwnership(() => true);
      await Promise.resolve();
    });

    expect(latest?.checkingAccess).toBe(false);
    expect(useStageStore.getState().isOwner).toBe(true);
    expect(useStageStore.getState().readOnly).toBe(false);
    expect(latest?.mayGenerate).toBe(false);
  });
});
