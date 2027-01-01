'use client';

import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useDiscussionTTS } from '@/lib/hooks/use-discussion-tts';
import type { RuntimeClient } from '@/runtime/contract/generated/sdk';
import { NativeChat, type ChatHost } from './session';

interface Options extends Omit<ChatHost, 'visible' | 'speech'> {
  client: RuntimeClient;
  ownerId: string;
  courseId: string;
  narration: Parameters<typeof useDiscussionTTS>[0];
}

// Mount only for a selected Native surface. The caller owns admission and
// supplies the already authenticated browser SDK; no implicit start or resume.
export function useNativeChat(options: Options) {
  const { client, courseId, ownerId } = options;
  const speech = useDiscussionTTS({ ...options.narration, resumableNarration: true });
  const session = useMemo(
    () => new NativeChat(client, courseId, ownerId),
    [client, courseId, ownerId],
  );
  useLayoutEffect(() => {
    session.bind({ ...options, speech, visible: () => document.visibilityState === 'visible' });
  });
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  useLayoutEffect(() => {
    session.mount();
    const hide = () => session.pageHide();
    const visibility = () => {
      if (document.visibilityState === 'visible') session.visible();
      else session.hidden();
    };
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
      session.dispose();
    };
  }, [session]);
  const blocked = !!speech.failedNarration || !!speech.retryingNarration;
  useLayoutEffect(() => session.audioBlocked(blocked), [blocked, session]);
  return { session, view, prime: speech.prime, retryNarration: speech.retryNarration };
}
