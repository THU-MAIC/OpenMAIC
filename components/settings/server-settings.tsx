'use client';

/**
 * Shared pieces of the settings panels that edit the workspace's model
 * configuration on the server: the loading and
 * unavailable states, the notices for what only the server configures, the
 * parts of a key field, and saving a provider from a service panel.
 */
import { type ReactNode } from 'react';
import { Eye, EyeOff, Loader2, LockKeyhole, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { TechnicalDetails } from '@/components/technical-details';
import { errorText, hostErrorText, sentenceOf } from '@/lib/i18n/error-text';
import { Button } from '@/components/ui/button';
import type { SlotCapability } from '@/lib/config/model-slots';
import { useI18n } from '@/lib/hooks/use-i18n';
import type {
  ApplyChange,
  ApplyResult,
  ModelSettingsChange,
  ModelSettingsClient,
  ModelSettingsView,
  SlotView,
} from '@/lib/model-settings/client';
import { findSlot } from '@/lib/model-settings/client';
import { useModelSettings } from '@/lib/model-settings/use-model-settings';
import {
  assignmentsForNewProvider,
  ROOT_SLOT,
  type ServiceEntry,
} from '@/lib/model-settings/services';
import { canAddService } from '@/lib/model-settings/shape';

import { SettingsNote, SettingsOutcome, SettingsPage, SettingsTooltip } from './settings-layout';

export type T = (key: string, options?: Record<string, unknown>) => string;

/**
 * Why a service of the settings failed. The reader is in the settings already,
 * so the sentences of `errors` that send them there have their own wording here.
 */
export function ProviderFailure({
  error,
  fallback = 'settings.connectionFailed',
}: {
  error: unknown;
  fallback?: string;
}) {
  const { t } = useI18n();
  const { message, messageKey, ...answer } = (error ?? {}) as {
    /** The SDK's; a browser exception has a number here. */
    code?: unknown;
    /** What the routes outside the SDK answer. */
    errorCode?: unknown;
    message?: string;
    messageKey?: string;
  };
  const code = [answer.code, answer.errorCode].find((value) => typeof value === 'string');
  let key =
    code === 'PROVIDER_ACTION_REQUIRED' || code === 'PROVIDER_DISABLED' ? messageKey : undefined;
  if (code === 'ASR_INPUT_TOO_LARGE') key = 'voice.error.tooLarge';
  if (fallback === 'settings.fetchModelsFailed') {
    if (code === 'PROVIDER_AUTH_FAILED') key = 'settings.fetchModelsAuthError';
    if (code === 'PROVIDER_NOT_FOUND') key = 'settings.fetchModelsNoEndpoint';
  }
  const sentence =
    hostErrorText(t, code) ||
    (key && t(key, { defaultValue: '', fallbackLng: false })) ||
    sentenceOf(t, `${SC}.failure.`, code) ||
    errorText(t, code, fallback);
  return (
    <>
      {sentence}
      <TechnicalDetails code={code} message={message} align="start" />
    </>
  );
}

export const SC = 'settings.serverConfig';

/** Why a change did not go through, in the user's language where it is ours to say. */
export function applyErrorText(result: { reason: string; code?: string }, t: T): string {
  if (result.reason === 'conflict') return t(`${SC}.conflict`);
  if (result.reason === 'locked') return t(`${SC}.lockedNow`);
  if (result.reason === 'unconfirmed') return t(`${SC}.unconfirmed`);
  return errorText(t, result.code, 'sandbox.requestFailed');
}

/** Report a change that did not go through. */
export function reportApply(
  result: ApplyResult,
  t: T,
): result is Extract<ApplyResult, { ok: true }> {
  if (!result.ok) toast.error(applyErrorText(result, t));
  return result.ok;
}

/**
 * The workspace's model settings for a section: shows loading, an error with
 * a retry, or that the server keeps none, and otherwise renders the section
 * with the view and the way to change it.
 */
export function ServerSettingsGate({
  client,
  title,
  always,
  children,
}: {
  client?: ModelSettingsClient;
  /** The page's title until it can show itself. */
  title?: string;
  /** What the page shows with or without the model settings. */
  always?: ReactNode;
  children: (view: ModelSettingsView, apply: ApplyChange) => ReactNode;
}) {
  const { t } = useI18n();
  const { state, apply, reload } = useModelSettings(client);
  const view = state.view;

  const page = (content: ReactNode) => {
    const shown = (
      <>
        {content}
        {always}
      </>
    );
    return title ? <SettingsPage title={title}>{shown}</SettingsPage> : shown;
  };

  if (state.phase === 'unavailable') {
    return page(
      <div className="space-y-1.5 py-4">
        <h3 className="text-lg font-bold">{t(`${SC}.unavailableTitle`)}</h3>
        <SettingsNote>{t(`${SC}.unavailableBody`)}</SettingsNote>
      </div>,
    );
  }
  if (!view) {
    if (state.phase === 'error') {
      return page(
        <div className="space-y-4 py-4">
          <SettingsOutcome failed>
            <ProviderFailure
              error={{ code: state.errorCode, message: state.error }}
              fallback="workspace.loadFailed"
            />
          </SettingsOutcome>
          <Button variant="outline" onClick={() => void reload()}>
            <RefreshCw className="size-4" aria-hidden="true" />
            {t(`${SC}.retry`)}
          </Button>
        </div>,
      );
    }
    return page(
      <div className="grid place-items-center py-16" role="status">
        <Loader2 className="size-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        <span className="sr-only">{t(`${SC}.loading`)}</span>
      </div>,
    );
  }
  return <>{children(view, apply)}</>;
}

/**
 * The notice of a service the server configures: nothing about it can be
 * changed here. It suggests adding a provider of one's own only where adding
 * one can change something (see canAddService).
 */
export function ServerConfiguredNotice({
  view,
  capability,
}: {
  view: ModelSettingsView;
  capability: SlotCapability;
}) {
  const { t } = useI18n();
  return (
    <SettingsNote data-server-configured-notice="">
      {t('settings.serverConfiguredNotice')}
      {canAddService(view, capability) && <> {t('settings.serverConfiguredAddOwn')}</>}
    </SettingsNote>
  );
}

/** Why a service cannot be set up here: only the server's configuration can. */
export function ServerOnlyNotice({ noUserKeys }: { noUserKeys?: boolean }) {
  const { t } = useI18n();
  return (
    <SettingsNote>{t(noUserKeys ? `${SC}.serverOnlyPolicy` : `${SC}.serverOnly`)}</SettingsNote>
  );
}

/** Where a key goes, on a lock at the start of its field (an input with `data-secured`). */
export function CredentialStorageHint() {
  const { t } = useI18n();
  return (
    <SettingsTooltip label={t('settings.credentialStorageHintDetail')}>
      <button
        type="button"
        aria-label={t('settings.credentialStorageHintDetail')}
        className="absolute start-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-(--settings-faint) outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <LockKeyhole className="size-3.5" aria-hidden="true" />
      </button>
    </SettingsTooltip>
  );
}

/** Shows what is typed in the key field it sits in. */
export function RevealKeyButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={t(shown ? `${SC}.hideKey` : `${SC}.showKey`)}
      className="absolute end-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-(--settings-mute) outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {shown ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
    </button>
  );
}

/** What a service panel may change about its provider. */
export interface ProviderFields {
  /** The name of an endpoint of the workspace's own. */
  name?: string;
  apiKey?: string;
  baseUrl?: string | null;
  models?: string[] | null;
  /** Omitted: keep the stored windows. Null or empty: remove them all. */
  modelContextWindows?: Record<string, number> | null;
  /** Omitted: keep the stored vision flags. Null or empty: remove them all. */
  modelVision?: Record<string, boolean> | null;
}

/**
 * Save a service's provider: add it (with the entry's preset and id) or
 * update it, against the view the panel shows. A provider just added fills
 * the root slots of what it serves that have nothing set yet, as setting up a
 * service always did.
 */
export async function saveServiceProvider(
  view: ModelSettingsView,
  apply: ApplyChange,
  entry: ServiceEntry,
  fields: ProviderFields,
  t: T,
): Promise<ModelSettingsView | null> {
  const preset = entry.provider?.preset ?? entry.preset?.id;
  if (!preset) return null;
  const change: ModelSettingsChange = { kind: 'provider', id: entry.id, preset, ...fields };
  const result = await apply(change, view);
  if (!reportApply(result, t)) return null;
  if (entry.provider) return result.view;
  const set = assignmentsForNewProvider(result.view, entry.id);
  if (!Object.keys(set).length) return result.view;
  const filled = await apply({ kind: 'slots', set }, result.view);
  return reportApply(filled, t) ? filled.view : result.view;
}

/** Remove a workspace provider: its slots follow their parents again. */
export async function removeServiceProvider(
  view: ModelSettingsView,
  apply: ApplyChange,
  providerId: string,
  t: T,
): Promise<boolean> {
  return reportApply(await apply({ kind: 'remove-provider', id: providerId }, view), t);
}

/** The props every Models and services panel takes. */
export interface ServicePanelProps {
  view: ModelSettingsView;
  apply: ApplyChange;
  entry: ServiceEntry;
}

/**
 * Whether the capability's root slot resolves to this provider, and the
 * model it uses: what the service is used for (selected in Models and services).
 */
export function rootUse(
  view: ModelSettingsView,
  capability: SlotCapability,
  providerId: string,
): { inUse: boolean; modelId?: string; slot?: SlotView } {
  const slot = findSlot(view, ROOT_SLOT[capability]);
  const effective = slot?.effective;
  if (effective?.status !== 'assigned' || effective.providerId !== providerId) {
    return { inUse: false, slot };
  }
  return { inUse: true, modelId: effective.modelId, slot };
}
