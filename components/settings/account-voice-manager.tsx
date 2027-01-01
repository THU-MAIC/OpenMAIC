'use client';

import { useEffect, useRef, useState } from 'react';
import { BookmarkMinus, Loader2, MoreHorizontal, Trash2, Upload } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { voiceAllowedByConfiguredCatalogue } from '@/lib/audio/constants';
import {
  MINIMAX_MIN_REFERENCE_DURATION_SECONDS,
  MIN_REFERENCE_DURATION_SECONDS,
} from '@/lib/audio/wav-validate';
import type { AccountVoice, ConfiguredTTSVoice } from '@/lib/audio/types';
import type { useAccountVoices } from '@/lib/audio/use-account-voices';
import { savedVoiceIsAvailable } from '@/lib/audio/voice-account';
import { VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import { registerVoiceFromReference } from '@/lib/audio/voice-registration-client';
import {
  normalizeElevenLabsReferenceAudio,
  normalizeMiniMaxReferenceAudio,
  removeLocalAccountVoice,
  saveAccountVoice,
  useAllVoiceProfiles,
} from '@/lib/audio/voxcpm-voices';
import { speechRuntime } from '@/lib/speech-client';
import { errorText } from '@/lib/i18n/error-text';
import { createLogger } from '@/lib/logger';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useSettingsStore } from '@/lib/store/settings';
import { cn } from '@/lib/utils';
import { voiceFailureText } from './voice-failure-text';
import { SettingsGroup } from './settings-layout';
import { VoicePreviewButton } from './voice-preview-button';

const log = createLogger('AccountVoices');

interface AccountVoiceManagerProps {
  providerId: 'minimax-tts' | 'elevenlabs-tts';
  serviceId: string;
  settingsRevision: number;
  account: ReturnType<typeof useAccountVoices>;
  personalKey: boolean;
  selectedVoice: string;
  configuredVoices?: ConfiguredTTSVoice[];
  onPreview: (id: string) => Promise<void>;
  previewingVoiceId: string | null;
  canPreview: boolean;
}

export function AccountVoiceManager(props: AccountVoiceManagerProps) {
  const local = useAllVoiceProfiles();
  return <AccountVoiceEditor key={local.accountScope} {...props} local={local} />;
}

function AccountVoiceEditor({
  providerId,
  serviceId,
  settingsRevision,
  selectedVoice,
  configuredVoices,
  onPreview,
  previewingVoiceId,
  canPreview,
  local,
  account,
  personalKey,
}: AccountVoiceManagerProps & {
  local: ReturnType<typeof useAllVoiceProfiles>;
}) {
  const { t } = useI18n();
  const isMiniMax = providerId === 'minimax-tts';
  const provider = isMiniMax ? 'MiniMax' : 'ElevenLabs';
  const minSeconds = isMiniMax
    ? MINIMAX_MIN_REFERENCE_DURATION_SECONDS
    : MIN_REFERENCE_DURATION_SECONDS;
  const hasVoiceCatalogue = !!configuredVoices?.length;
  const discoversAccountVoices = personalKey && !hasVoiceCatalogue;
  const canDeleteRemote = personalKey && account.canDeleteRemote;
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [operation, setOperation] = useState<'create' | 'remove' | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState('');
  const [verification, setVerification] = useState<{ id: string; name: string } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const saved = local.profiles.filter((profile) => profile.providerId === providerId);
  const rows = new Map<
    string,
    {
      id: string;
      name: string;
      kind: AccountVoice['kind'];
      local: boolean;
      canDelete: boolean;
      available: boolean;
    }
  >();
  for (const profile of saved) {
    rows.set(profile.id, {
      id: profile.id,
      name: profile.name,
      kind: 'clone',
      local: true,
      available: savedVoiceIsAvailable(profile, account.catalogue),
      // With an explicit catalogue no remote list is fetched. The server
      // rechecks ownership before deleting a clone created by this account.
      canDelete: isMiniMax || hasVoiceCatalogue,
    });
  }
  for (const voice of account.voices) {
    const existing = rows.get(voice.id);
    const canDelete = isMiniMax
      ? voice.kind !== 'system'
      : voice.kind === 'clone' && voice.canDeleteRemote === true;
    if (existing) {
      existing.kind = voice.kind;
      existing.canDelete = canDelete;
    } else if (!isMiniMax || voice.kind !== 'system') {
      rows.set(voice.id, { ...voice, local: false, canDelete, available: true });
    }
  }
  const nameCounts = new Map<string, number>();
  for (const { name } of rows.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const confirming = canDeleteRemote && confirmId ? rows.get(confirmId) : undefined;
  useEffect(() => {
    if (confirmId && !confirming?.canDelete) setConfirmId(null);
  }, [confirmId, confirming]);

  const failureText = (error: unknown, fallbackKey: string) => {
    log.error('Voice request failed:', error);
    return voiceFailureText(t, error, fallbackKey, { provider, minSeconds });
  };

  const clearSample = () => {
    setName('');
    setFile(null);
    if (fileInput.current) fileInput.current.value = '';
  };

  const createVoice = async () => {
    const scope = local.accountScope;
    if (!scope || !file || !name.trim()) return;
    setOperation('create');
    setError('');
    try {
      const audio = await (isMiniMax
        ? normalizeMiniMaxReferenceAudio(file)
        : normalizeElevenLabsReferenceAudio(file));
      if (!mounted.current) return;
      const id = await registerVoiceFromReference(providerId, {
        name: name.trim(),
        accountScope: scope,
        referenceAudio: audio.blob,
        expectedServiceId: serviceId,
        expectedRevision: settingsRevision,
      });
      // Registration may complete after navigation. Keep the result with its original account.
      try {
        await saveAccountVoice(providerId, id, name, scope);
      } finally {
        if (mounted.current) {
          // Enrollment already created the remote voice, even if local storage is unavailable.
          clearSample();
          account.refresh();
        }
      }
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof VoiceVerificationRequiredError) {
        clearSample();
        setVerification({ id: error.voiceId, name: name.trim() });
      } else {
        setError(failureText(error, 'settings.voxcpmCloneSaveFailed'));
      }
    } finally {
      if (mounted.current) setOperation(null);
    }
  };

  const removeVoice = async (id: string, atProvider: boolean) => {
    const row = rows.get(id);
    if (!row) return;
    setOperation('remove');
    setError('');
    try {
      if (atProvider) {
        if (!canDeleteRemote || !row.canDelete) return;
        if (row.kind === 'system') return;
        await speechRuntime.deleteVoice({
          id,
          body: {
            provider: providerId,
            service: serviceId,
            expectedSeq: settingsRevision,
            kind: row.kind,
          },
        });
        if (mounted.current) account.refresh();
      }
      if (row.local && local.accountScope) {
        await removeLocalAccountVoice(providerId, id, local.accountScope);
      }
      if (!mounted.current) return;
      let stillListed =
        account.voices.some((voice) => voice.id === id) ||
        configuredVoices?.some((voice) => voice.id === id);
      // The voice may also have been activated by a class since the list was last read.
      if (!atProvider && !configuredVoices?.length && !stillListed) {
        const voices = await account.refresh();
        if (!mounted.current) return;
        stillListed = voices?.some((voice) => voice.id === id);
      }
      const state = useSettingsStore.getState();
      if (
        (atProvider || !stillListed) &&
        state.ttsVoiceProviderId === providerId &&
        state.ttsVoice === id
      ) {
        state.setTTSVoice('', providerId);
      }
    } catch (error) {
      if (mounted.current) setError(failureText(error, 'settings.accountVoiceDeleteFailed'));
    } finally {
      if (mounted.current) setOperation(null);
    }
  };

  return (
    <section className="space-y-8">
      {verification && !rows.has(verification.id) && (
        <div
          className="flex flex-wrap items-center gap-2 text-sm font-medium leading-6"
          role="status"
        >
          <p>
            {t('settings.elevenLabsVoiceVerification', { name: verification.name })}{' '}
            <code className="break-all">{verification.id}</code>
          </p>
          {discoversAccountVoices ? (
            <Button
              type="button"
              variant="outline"
              disabled={account.loading}
              onClick={() => void account.refresh()}
            >
              {t('settings.usage.refresh')}
            </Button>
          ) : (
            <p>{t('settings.elevenLabsVerifiedVoiceCatalogue')}</p>
          )}
        </div>
      )}
      {(rows.size > 0 || (!local.error && !account.error)) && (
        <SettingsGroup title={t('settings.accountVoiceTitle', { provider })} list={rows.size > 0}>
          {rows.size === 0 && (
            <p className="py-3 text-base font-semibold" role="status">
              {t(
                account.loading || local.loading
                  ? 'common.loading'
                  : 'settings.voxcpmNoCustomVoices',
              )}
            </p>
          )}
          {[...rows.values()].map((row) => {
            const canNarrate =
              isMiniMax ||
              (row.available &&
                (!hasVoiceCatalogue ||
                  voiceAllowedByConfiguredCatalogue(providerId, row.id, configuredVoices)));
            return (
              <li
                key={row.id}
                className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5"
              >
                <div className="min-w-32 flex-1">
                  <div
                    title={row.name === row.id ? row.name : `${row.name} · ${row.id}`}
                    className={cn(
                      'truncate text-base font-semibold',
                      selectedVoice === row.id && 'text-(--settings-accent)',
                    )}
                  >
                    {row.name}
                  </div>
                  {row.name !== row.id && (!canNarrate || (nameCounts.get(row.name) ?? 0) > 1) && (
                    <div title={row.id} className="truncate text-sm font-medium">
                      {row.id}
                    </div>
                  )}
                </div>
                <div className="ms-auto flex max-w-full items-center gap-2">
                  <VoicePreviewButton
                    previewing={previewingVoiceId === row.id}
                    disabled={previewingVoiceId !== row.id && (!canPreview || !canNarrate || busy)}
                    onClick={() => void onPreview(row.id)}
                  />
                  <Button
                    type="button"
                    variant={selectedVoice === row.id ? 'secondary' : 'outline'}
                    className="h-auto min-h-9 min-w-0 shrink whitespace-normal"
                    disabled={!canNarrate}
                    aria-pressed={selectedVoice === row.id}
                    onClick={() => useSettingsStore.getState().setTTSVoice(row.id, providerId)}
                  >
                    {t(
                      selectedVoice === row.id
                        ? 'settings.serverConfig.inUse'
                        : 'settings.serverConfig.useForNarration',
                    )}
                  </Button>
                  {(row.local || (canDeleteRemote && row.canDelete)) && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          aria-label={t('settings.more')}
                          disabled={busy}
                        >
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        className="settings-skin w-max max-w-[calc(100vw-2rem)]"
                      >
                        {row.local && (
                          <DropdownMenuItem onSelect={() => void removeVoice(row.id, false)}>
                            <BookmarkMinus />
                            {t('settings.accountVoiceRemoveLocal')}
                          </DropdownMenuItem>
                        )}
                        {canDeleteRemote && row.canDelete && (
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => setConfirmId(row.id)}
                          >
                            <Trash2 />
                            {t('settings.accountVoiceDeleteRemote', { provider })}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </li>
            );
          })}
        </SettingsGroup>
      )}
      {(error || local.error || account.error) && (
        <div role="alert" className="flex items-center gap-2 text-sm font-medium text-destructive">
          {error ||
            local.error ||
            (account.error &&
              errorText(t, account.error, 'settings.accountVoiceListFailed', { provider }))}
          {(local.error || account.error) && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void local.refresh();
                account.refresh();
              }}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}
      <SettingsGroup
        title={t('settings.voxcpmAddClone')}
        note={
          <>
            <span id="account-voice-reference-hint">
              {t('settings.accountVoiceReferenceHint', { minSeconds })}
            </span>
            {isMiniMax && <> {t('settings.minimaxActivationHint')}</>}
            {!isMiniMax && hasVoiceCatalogue && <> {t('settings.elevenLabsVoiceCatalogueHint')}</>}
          </>
        }
      >
        <div className="flex flex-wrap gap-2 py-3">
          <Input
            id="account-voice-name"
            aria-label={t('settings.voxcpmCloneVoiceNamePlaceholder')}
            placeholder={t('settings.voxcpmCloneVoiceNamePlaceholder')}
            value={name}
            disabled={busy || !local.accountScope}
            onChange={(event) => setName(event.target.value)}
            className="min-w-40 flex-1"
          />
          <input
            ref={fileInput}
            id="account-voice-reference"
            type="file"
            accept="audio/*"
            hidden
            disabled={busy || !local.accountScope}
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
          <Button
            type="button"
            variant="outline"
            disabled={busy || !local.accountScope}
            onClick={() => fileInput.current?.click()}
            aria-label={t('settings.voxcpmUploadReferenceAudio')}
            aria-describedby="account-voice-reference-hint"
            title={file?.name}
          >
            <Upload />
            <span className="max-w-44 truncate">
              {file?.name || t('settings.voxcpmUploadReferenceAudio')}
            </span>
          </Button>
          <Button
            type="button"
            disabled={busy || !file || !name.trim() || !local.accountScope}
            onClick={() => void createVoice()}
          >
            {operation === 'create' && <Loader2 className="animate-spin" />}
            {t('settings.voxcpmAddClone')}
          </Button>
        </div>
      </SettingsGroup>
      <AlertDialog
        open={!!confirming?.canDelete}
        onOpenChange={(open) => !open && setConfirmId(null)}
      >
        <AlertDialogContent className="settings-skin">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings.accountVoiceDeleteRemote', { provider })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('settings.accountVoiceDeleteConfirm', { provider, name: confirming?.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (confirming) void removeVoice(confirming.id, true);
              }}
            >
              {t('settings.accountVoiceDeleteRemote', { provider })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
