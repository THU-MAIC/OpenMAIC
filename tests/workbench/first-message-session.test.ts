import { beforeEach, expect, it, vi } from 'vitest';

const createSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/session-client', () => ({ workbenchSessions: { createSession } }));

import { startConversationWithFirstMessage } from '@/lib/workbench/first-message-session';

const material = { materialId: 'mat-1', name: 'a.pdf', bytes: 1 };
const elementRef = {
  kind: 'slide-element' as const,
  stageId: 'stage-1',
  sceneId: 'scene-1',
  elementId: 'title-1',
  elementType: 'text',
  label: 'Title',
};
const courseRef = { kind: 'course' as const, stageId: 'stage-1', title: 'Refraction' };

beforeEach(() => {
  createSession.mockReset().mockResolvedValue('session-1');
});

it('starts a conversation about a course with everything the message carries', async () => {
  const onCreated = vi.fn();
  const message = { text: 'A shorter ending', materials: [material], courseRefs: [courseRef] };

  await expect(
    startConversationWithFirstMessage({
      ...message,
      courseId: 'stage-1',
      elementRefs: [elementRef],
      onCreated,
    }),
  ).resolves.toEqual({ sessionId: 'session-1', elementRefsAccepted: true });

  expect(createSession.mock.calls).toEqual([
    [{ ...message, courseId: 'stage-1', elementRefs: [elementRef] }],
  ]);
  expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-1');
});

it('leaves out, and says so, the elements of a conversation about no course', async () => {
  await expect(
    startConversationWithFirstMessage({ text: 'A lesson on tides', elementRefs: [elementRef] }),
  ).resolves.toEqual({ sessionId: 'session-1', elementRefsAccepted: false });
  expect(createSession).toHaveBeenCalledWith({ text: 'A lesson on tides' });

  await expect(startConversationWithFirstMessage({ text: 'Tides' })).resolves.toMatchObject({
    elementRefsAccepted: true,
  });
});

it('announces no conversation when none could be created', async () => {
  createSession.mockRejectedValue(new Error('nope'));
  const onCreated = vi.fn();
  await expect(startConversationWithFirstMessage({ text: 'hi', onCreated })).rejects.toThrow(
    'nope',
  );
  expect(onCreated).not.toHaveBeenCalled();
});
