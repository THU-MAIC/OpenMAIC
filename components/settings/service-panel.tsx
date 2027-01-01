'use client';

// What the views of a service share: whether it can be changed here and why not, and
// what a test of it came to.

import type { ReactNode } from 'react';

import type { SlotCapability } from '@/lib/config/model-slots';
import type { ServiceEntry } from '@/lib/model-settings/services';

import {
  ServerConfiguredNotice,
  ServerOnlyNotice,
  type ServicePanelProps,
} from './server-settings';
import { SettingsOutcome } from './settings-layout';

/** Whether the workspace may change this service: its own, or one it can add. */
export const isEntryEditable = (entry: ServiceEntry) =>
  entry.state === 'workspace' || entry.state === 'available';

/** What a test came to; no `ok` while none was made. */
export interface TestOutcome {
  ok?: boolean;
  message?: ReactNode;
}

export function TestResult({ outcome }: { outcome: TestOutcome }) {
  if (outcome.ok === undefined || !outcome.message) return null;
  return <SettingsOutcome failed={!outcome.ok}>{outcome.message}</SettingsOutcome>;
}

/** Why a service is only shown: the server configures it, or only the server can. */
export function ServiceNotice({
  view,
  entry,
  capability,
}: Omit<ServicePanelProps, 'apply'> & { capability: SlotCapability }) {
  if (entry.state === 'deployment')
    return <ServerConfiguredNotice view={view} capability={capability} />;
  if (entry.state === 'server-only') return <ServerOnlyNotice noUserKeys={!view.allowUserKeys} />;
  return null;
}
