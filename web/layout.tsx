import { Outlet, ScrollRestoration } from 'react-router-dom';

import { AccessCodeGuard } from '@/components/access-code-guard';
import { AgentRegistryInit } from '@/components/agent-registry-init';
import { NativeChatContext } from '@/components/classroom/native-chat-context';
import { ModelSettingsInit } from '@/components/model-settings-init';
import { OwnerSettingsInit } from '@/components/owner-settings-init';
import { StorageHealthNotice } from '@/components/storage-health-notice';
import { Toaster } from '@/components/ui/sonner';
import { useBootstrap } from '@/lib/bootstrap/context';

import { host } from './host';

/** Around every page. */
export function Layout() {
  const { nativeChatEnabled } = useBootstrap();
  return (
    // Around the Toaster too: a toast renders where the Toaster is.
    <host.HostProviders>
      <ModelSettingsInit />
      <AgentRegistryInit />
      <NativeChatContext value={nativeChatEnabled}>
        <AccessCodeGuard>
          <OwnerSettingsInit />
          <Outlet />
        </AccessCodeGuard>
      </NativeChatContext>
      <Toaster position="top-center" />
      {/* After the Toaster: this one raises a toast on mount when persistence is
          already broken, and a toast raised before its host exists has nowhere to go. */}
      <StorageHealthNotice />
      <ScrollRestoration />
    </host.HostProviders>
  );
}
