'use client';

import { useEffect } from 'react';

import {
  loadAgentRegistry,
  useAgentRegistry,
  whenAgentRegistryLoaded,
} from '@/lib/orchestration/registry/store';
import { watchOwnerNotifications } from '@/lib/owner-notifications-client';

/**
 * Read the owner's custom agents into the agent registry once per page (after
 * the one-time import of the ones an earlier build kept in this browser), and
 * again whenever one changes elsewhere. Renders nothing.
 */
export function AgentRegistryInit() {
  useEffect(() => {
    void whenAgentRegistryLoaded();
  }, []);

  // Until the list could be read, there is nothing to keep up to date: the
  // access code may be missing, or the server keeps no agents.
  const loaded = useAgentRegistry((state) => state.customAgentsLoaded);
  useEffect(() => {
    if (!loaded) return;
    // A read that fails leaves the registry as it was.
    const read = () => void loadAgentRegistry().catch(() => {});
    const notifications = watchOwnerNotifications({
      onCaughtUp: read,
      onChange: ({ type }) => {
        if (type === 'agent') read();
      },
    });
    return () => notifications.close();
  }, [loaded]);

  return null;
}
