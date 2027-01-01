'use client';

/**
 * Settings of an earlier build that could not be moved to the server and are
 * kept in this browser instead (`lib/legacy-browser-import/model-settings-unimported.ts`):
 * listed with the reason, so the user can set them up again, until the user
 * discards them. One without a key leaves the list by itself once the view
 * shows it set up again (see {@link settledUnimported}). A kept key is never
 * dropped on a guess: it can be copied until the user discards it.
 */
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import type { SlotCapability } from '@/lib/config/model-slots';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  discardUnimported,
  forgetUnimported,
  readUnimported,
  unimportedKey,
  type UnimportedModelSetting,
  type UnimportedReason,
} from '@/lib/legacy-browser-import/model-settings-unimported';
import type { ModelSettingsView } from '@/lib/model-settings/client';

import { ConfirmButton, SettingsGroup, SettingsRow } from './settings-layout';

const CAPABILITY_LABEL: Record<SlotCapability, string> = {
  chat: 'settings.providers',
  tts: 'settings.ttsSettings',
  asr: 'settings.asrSettings',
  image: 'settings.imageSettings',
  video: 'settings.videoSettings',
  webFetch: 'settings.webFetchSettings',
  webSearch: 'settings.webSearchSettings',
  document: 'settings.documentParsingSettings',
};

const REASON_KEY: Record<UnimportedReason, string> = {
  refused: 'settings.unimported.reason.refused',
  reserved: 'settings.unimported.reason.reserved',
  'custom-service': 'settings.unimported.reason.customService',
  'key-pair': 'settings.unimported.reason.keyPair',
  unsupported: 'settings.unimported.reason.unsupported',
  unconfirmed: 'settings.unimported.reason.unconfirmed',
};

/**
 * The kept items the view shows were set up again, by {@link unimportedKey}.
 *
 * A slot is set up again once the workspace sets it. A provider without a key
 * is, once a workspace provider of its preset that was not there when it was
 * kept (`knownProviders`) exists. A provider that holds a key (or a key pair)
 * never leaves by itself: nothing in the view confirms the workspace holds
 * that key, so only the user discards it.
 */
export function settledUnimported(
  items: readonly UnimportedModelSetting[],
  view: ModelSettingsView,
): string[] {
  return items
    .filter((item) => {
      if (item.kind === 'slot') {
        return view.slots.some((slot) => slot.slot === item.id && slot.assignment !== undefined);
      }
      if (!item.preset) return false;
      const { apiKey, accessKeyId, accessKeySecret } = item.settings;
      if (apiKey || accessKeyId || accessKeySecret) return false;
      const known = new Set(item.knownProviders ?? []);
      return view.providers.some(
        (provider) =>
          provider.source === 'workspace' &&
          provider.preset === item.preset &&
          !known.has(provider.id),
      );
    })
    .map(unimportedKey);
}

export function UnimportedSettingsNotice({ view }: { view: ModelSettingsView }) {
  const { t } = useI18n();
  /** Bumped when the user discards the list, to read the storage again. */
  const [discarded, setDiscarded] = useState(0);

  // Read from the browser's storage whenever the view changes: what was set
  // up again leaves the list (and the storage, below).
  const { items, settled } = useMemo(() => {
    void discarded;
    const kept = readUnimported().items;
    const done = settledUnimported(kept, view);
    return { items: kept.filter((item) => !done.includes(unimportedKey(item))), settled: done };
  }, [view, discarded]);
  useEffect(() => {
    if (settled.length) forgetUnimported(settled);
  }, [settled]);

  if (!items.length) return null;

  const copyKey = async (key: string) => {
    try {
      await navigator.clipboard.writeText(key);
      toast.success(t('settings.unimported.keyCopied'));
    } catch {
      toast.error(t('settings.unimported.copyFailed'));
    }
  };

  return (
    <div role="status">
      <SettingsGroup
        list
        title={t('settings.unimported.title')}
        aside={
          <ConfirmButton
            label={t('settings.unimported.dismiss')}
            confirmLabel={t('settings.unimported.dismissTitle')}
            onConfirm={() => {
              discardUnimported();
              setDiscarded((count) => count + 1);
            }}
          />
        }
        note={t('settings.unimported.description')}
      >
        {items.map((item) => {
          const { apiKey, accessKeyId, accessKeySecret } = item.settings;
          const keyPair =
            accessKeyId || accessKeySecret
              ? `AccessKey ID: ${accessKeyId ?? ''}\nAccessKey Secret: ${accessKeySecret ?? ''}`
              : undefined;
          const key = apiKey ?? keyPair;
          return (
            <SettingsRow
              key={unimportedKey(item)}
              list
              label={
                item.kind === 'slot'
                  ? t('settings.unimported.modelChoice', {
                      slot: item.id,
                      assignment: item.settings.assignment ?? '—',
                    })
                  : item.capability
                    ? `${item.name} · ${t(CAPABILITY_LABEL[item.capability])}`
                    : item.name
              }
              note={
                <>
                  {item.settings.baseUrl && (
                    <span className="block break-all">{item.settings.baseUrl}</span>
                  )}
                  <span className="text-(--settings-warn-ink)">
                    {t(REASON_KEY[item.reason] ?? REASON_KEY.unconfirmed, {
                      detail: item.detail ?? '',
                    })}
                  </span>
                </>
              }
            >
              {key && (
                <Button variant="outline" onClick={() => void copyKey(key)}>
                  {t(apiKey ? 'settings.unimported.copyKey' : 'settings.unimported.copyKeyPair')}
                </Button>
              )}
            </SettingsRow>
          );
        })}
      </SettingsGroup>
    </div>
  );
}
