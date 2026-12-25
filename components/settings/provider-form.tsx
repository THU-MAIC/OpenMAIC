'use client';

// A service's own settings: its key, its address and its models. The fields are a draft that Save writes in one go; a service saved for the
// first time is then the one its capability uses. What belongs to the user rather
// than to the service (speed, language, a trial) follows below and is kept at once.

import { useId, useRef, useState, type ReactNode } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PROVIDERS, type ProviderId } from '@/lib/ai/providers';
import { OPENAI_COMPATIBLE_IMAGE_PRESET_ID } from '@/lib/config/preset-ids';
import { regionalEndpointTemplate } from '@/lib/config/official-endpoints';
import { isAccountPlanPreset } from '@/lib/config/token-plan-presets';
import { useI18n } from '@/lib/hooks/use-i18n';
import { findSlot, type ApplyChange, type ModelSettingsView } from '@/lib/model-settings/client';
import { newProviderId, PROVIDER_ONLY_CAPABILITIES } from '@/lib/model-settings/edit';
import { listProviderModels, testProvider } from '@/lib/model-settings/provider-checks';
import { assignService, type ServiceEntry } from '@/lib/model-settings/services';
import { slotEditable } from '@/lib/model-settings/shape';
import { hasMultipleEndpointHosts } from '@/lib/utils/endpoint-hosts';

import { ASRSettings } from './asr-settings';
import type { CapabilityGroup, CapabilityPart } from './capability-groups';
import { ImageSettings } from './image-settings';
import { ModelListField, parseWindow, type ModelDraft } from './model-list-field';
import { applyErrorText } from './models/slot-meta';
import { PDFSettings } from './pdf-settings';
import {
  droppedModelChange,
  modelDrafts,
  modelFields,
  type ListedCapability,
} from './provider-draft';
import { PROVIDER_SIGNUP_LINKS } from './provider-links';
import {
  CredentialStorageHint,
  ProviderFailure,
  removeServiceProvider,
  reportApply,
  RevealKeyButton,
  saveServiceProvider,
  SC,
  type ProviderFields,
} from './server-settings';
import { capabilityServices, defaultAddress, needsKey } from './service-catalog';
import { entryIcon, entryName } from './service-display';
import { ServiceLogo } from './service-logo';
import { isEntryEditable, ServiceNotice, TestResult, type TestOutcome } from './service-panel';
import { ConfirmButton, SettingsNote, SettingsSegments } from './settings-layout';
import { useSettingsEscape } from './settings-dialog-context';
import { SubView, SubViewTitle } from './sub-view';
import { TTSSettings } from './tts-settings';
import { WebSearchSettings } from './web-search-settings';

const SF = 'settings.serviceForm';

/** The protocols an endpoint of one's own can speak, and the preset each one is. */
const PROTOCOLS = [
  { preset: 'openai-compatible', nameKey: 'settings.apiModeOpenAI' },
  { preset: 'anthropic', nameKey: 'settings.apiModeAnthropic' },
  { preset: 'google', nameKey: 'settings.apiModeGoogle' },
] as const;

/** The capabilities whose services the server can check without making anything. */
const TESTABLE = new Set(['chat', 'image', 'video', 'document']);

/** One field: its name, the control, and what is wrong with it. */
function Field({
  label,
  htmlFor,
  error,
  hint,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  error?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-1.5 @xl:grid-cols-[132px_minmax(0,1fr)]">
      <Label
        htmlFor={htmlFor}
        className="flex items-center text-[13px] font-medium leading-5 text-(--settings-soft) @xl:h-8"
      >
        {label}
      </Label>
      <div className="min-w-0 space-y-1.5">
        {children}
        {error && (
          <p role="alert" className="text-xs leading-5 text-(--settings-danger)">
            {error}
          </p>
        )}
        {hint && <div className="text-xs leading-5 text-(--settings-mute)">{hint}</div>}
      </div>
    </div>
  );
}

interface Draft {
  name: string;
  protocol: string;
  apiKey: string;
  /** Doubao's key is an app id and an access key, stored as one. */
  appId: string;
  /** Drops the stored key on saving. */
  dropKey: boolean;
  baseUrl: string;
  models: ModelDraft[];
}

type Problem = 'name' | 'key' | 'baseUrl' | 'models' | 'window';

export function ProviderForm({
  view,
  apply,
  group,
  part,
  entryId,
  onBack,
  onMain,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  group: CapabilityGroup;
  part: CapabilityPart;
  /** The service to set up; null for an endpoint of the workspace's own. */
  entryId: string | null;
  /** To the capability's services. */
  onBack: () => void;
  onMain: () => void;
}) {
  const { t, locale } = useI18n();
  const { capability } = part;
  const ids = useId();
  const [savedId, setSavedId] = useState(entryId);
  const services = capabilityServices(view, capability);
  const found = [...services.added, ...services.services].find((entry) => entry.id === savedId);

  // A service that serves nothing yet is taken into use once it is saved.
  const [fresh] = useState(!found?.provider);
  const custom = entryId === null;
  const customPreset = (protocol: string) =>
    capability === 'image' ? OPENAI_COMPATIBLE_IMAGE_PRESET_ID : protocol;

  const draftOf = (entry: ServiceEntry | undefined): Draft => ({
    name: entry?.provider?.name ?? '',
    protocol: entry?.provider?.preset ?? PROTOCOLS[0].preset,
    apiKey: '',
    appId: '',
    dropKey: false,
    baseUrl: entry?.provider?.baseUrl ?? '',
    models:
      entry && (capability === 'chat' || capability === 'image')
        ? modelDrafts(entry.preset, entry.provider, capability)
        : [],
  });
  const [basis, setBasis] = useState(() => draftOf(found));
  const [draft, setDraft] = useState(basis);
  const [problems, setProblems] = useState<ReadonlySet<Problem>>(new Set());
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | 'fetch' | null>(null);
  const [test, setTest] = useState<TestOutcome>({});
  const cancel = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);

  const presetId = customPreset(draft.protocol);
  const entry: ServiceEntry | undefined =
    found ??
    (custom
      ? {
          id: newProviderId(view, draft.name.trim() || 'custom'),
          registryId:
            capability === 'image'
              ? 'openai-image'
              : presetId === 'openai-compatible'
                ? 'openai'
                : presetId,
          state: 'available',
          // Another protocol's own models are not this endpoint's.
          preset: view.presets.find((preset) => preset.id === presetId),
        }
      : undefined);

  const update = (change: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...change }));
    setProblems(new Set());
    setTest({});
  };

  const account = !!entry?.provider && isAccountPlanPreset(entry.provider.preset);
  const connection = !!entry && isEntryEditable(entry) && !account;
  const provider = entry?.provider;
  const preset = entry?.preset;
  const listed: ListedCapability | undefined =
    connection &&
    (capability === 'chat' ||
      (capability === 'image' && preset?.id === OPENAI_COMPATIBLE_IMAGE_PRESET_ID))
      ? (capability as ListedCapability)
      : undefined;
  const keyNeeded = !!entry && !custom && needsKey(view, entry, capability);
  // Services that take a key without needing one: a compatible endpoint, a search service.
  const keyShown = connection && (keyNeeded || ['chat', 'image', 'webSearch'].includes(capability));
  const storedKey = !!provider?.key?.set && !provider.key.unreadable;
  const doubao = entry?.registryId === 'doubao-tts';
  const typedKey = doubao
    ? draft.appId.trim() && draft.apiKey.trim()
      ? `${draft.appId.trim()}:${draft.apiKey.trim()}`
      : ''
    : draft.apiKey.trim();

  const region =
    entry && (capability === 'tts' || capability === 'asr')
      ? regionalEndpointTemplate(capability, entry.registryId)
      : undefined;
  const address = entry && !custom ? defaultAddress(entry, capability) : undefined;
  const multiHost = hasMultipleEndpointHosts(Object.values(preset?.capabilityBaseUrls ?? {}));
  const addressEditable =
    connection && (!!region || !!preset?.customEndpoint || !!preset?.requiresBaseUrl || custom);
  const addressNeeded = custom || !!preset?.requiresBaseUrl || !!region;
  const registry =
    capability === 'chat' && entry && Object.hasOwn(PROVIDERS, entry.registryId)
      ? PROVIDERS[entry.registryId as ProviderId]
      : undefined;

  const dirty =
    draft.name.trim() !== basis.name ||
    !!draft.apiKey ||
    !!draft.appId ||
    draft.dropKey ||
    draft.baseUrl.trim() !== basis.baseUrl ||
    JSON.stringify(draft.models) !== JSON.stringify(basis.models);
  // Escape leaves the form, but never drops what was typed: it goes to Cancel first.
  useSettingsEscape(true, () => {
    if (dirty && document.activeElement !== cancel.current) cancel.current?.focus();
    else onBack();
  });

  if (!entry) return null;

  const check = (needModels: boolean): ReadonlySet<Problem> => {
    const found = new Set<Problem>();
    if (custom && !draft.name.trim()) found.add('name');
    const halfKey = doubao && !typedKey && !!(draft.appId.trim() || draft.apiKey.trim());
    if (halfKey || (keyShown && keyNeeded && !storedKey && !typedKey)) found.add('key');
    if (addressEditable && addressNeeded && !draft.baseUrl.trim()) found.add('baseUrl');
    if (needModels && listed && !draft.models.some((model) => model.enabled)) found.add('models');
    if (draft.models.some((model) => model.enabled && Number.isNaN(parseWindow(model.window))))
      found.add('window');
    setProblems(found);
    if (found.size) {
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
    }
    return found;
  };

  /** Writes the draft; the saved view, or null when the server did not take it. */
  const persist = async (): Promise<ModelSettingsView | null> => {
    let current: ModelSettingsView | null = view;
    if (connection) {
      const fields: ProviderFields = {
        ...(draft.name.trim() !== basis.name ? { name: draft.name.trim() } : {}),
        ...(typedKey ? { apiKey: typedKey } : draft.dropKey ? { apiKey: '' } : {}),
        ...(draft.baseUrl.trim() !== basis.baseUrl
          ? { baseUrl: draft.baseUrl.trim() || null }
          : {}),
        ...(listed ? modelFields(draft.models, basis.models, preset, listed) : {}),
      };
      if (!provider || Object.keys(fields).length) {
        current = await saveServiceProvider(view, apply, entry, fields, t);
        if (!current) return null;
        if (listed && fields.models !== undefined) {
          const change = droppedModelChange(current, entry.id, listed);
          const moved = change && (await apply(change, current));
          if (moved && !reportApply(moved, t)) return null;
          if (moved?.ok) current = moved.view;
        }
      }
      setSavedId(entry.id);
      const saved = current.providers.find((item) => item.id === entry.id);
      const slot = findSlot(current, part.slot);
      const used = slot?.effective;
      const model = saved?.capabilities[capability]?.models[0]?.id;
      if (
        fresh &&
        saved?.capabilities[capability] &&
        slotEditable(slot) &&
        !(used?.status === 'assigned' && used.providerId === entry.id) &&
        (capability !== 'chat' || model)
      ) {
        const taken = await assignService(
          apply,
          current,
          { ...entry, provider: saved },
          part.slot,
          PROVIDER_ONLY_CAPABILITIES.includes(capability) ? undefined : model,
        );
        if (!taken.ok) {
          toast.error(applyErrorText(taken, t));
          return null;
        }
        current = taken.view;
      }
      const services = capabilityServices(current, capability);
      const next = draftOf(services.added.find((item) => item.id === entry.id));
      // Models that were found or switched off stay listed while the form is open.
      const kept = new Set(next.models.map((item) => item.id));
      next.models = [
        ...next.models,
        ...draft.models.filter((item) => !item.enabled && !kept.has(item.id)),
      ];
      setBasis(next);
      setDraft(next);
    }
    return current;
  };

  const run = async (kind: 'save' | 'test' | 'fetch', action: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  };

  const save = () => {
    if (check(true).size) return;
    void run('save', async () => {
      if (!(await persist())) return;
      toast.success(t(`${SF}.saved`));
      onBack();
    });
  };

  const runTest = () => {
    if (check(true).size) return;
    void run('test', async () => {
      setTest({});
      const saved = dirty || !provider ? await persist() : view;
      if (!saved) return;
      const model = saved.providers.find((item) => item.id === entry.id)?.capabilities[capability]
        ?.models[0]?.id;
      try {
        await testProvider(entry.id, {
          capability: capability as 'chat',
          ...(model ? { model } : {}),
        });
        setTest({ ok: true, message: t('settings.connectionSuccess') });
      } catch (error) {
        setTest({ ok: false, message: <ProviderFailure error={error} /> });
      }
    });
  };

  const fetchModels = () => {
    if (check(false).size) return;
    void run('fetch', async () => {
      setTest({});
      if ((dirty || !provider) && !(await persist())) return;
      try {
        const { models } = await listProviderModels(entry.id);
        setDraft((current) => {
          const known = new Set(current.models.map((model) => model.id));
          // The first list of an endpoint without one is what it serves, if it is short.
          const enabled = !current.models.some((model) => model.enabled) && models.length <= 5;
          const added = models
            .filter((model) => !known.has(model.id))
            .map((model) => ({ id: model.id, name: model.id, enabled, added: true, window: '' }));
          return { ...current, models: [...current.models, ...added] };
        });
        const known = new Set(draft.models.map((model) => model.id));
        const n = models.filter((model) => !known.has(model.id)).length;
        setTest({ ok: true, message: t(`${SF}.fetched`, { n }) });
      } catch (error) {
        setTest({
          ok: false,
          message: <ProviderFailure error={error} fallback="settings.fetchModelsFailed" />,
        });
      }
    });
  };

  const name =
    custom && !found ? t('settings.serviceView.custom') : entryName(entry, capability, t);
  const back = t('settings.serviceView.back', {
    name: t('settings.serviceView.heading', { name: t(group.nameKey) }),
  });
  const links = PROVIDER_SIGNUP_LINKS[entry.id];
  const catalogue = listed ? (preset?.capabilities[listed]?.models ?? []) : [];
  const changedList =
    catalogue.length > 0 &&
    (draft.models.some((model) => model.enabled !== !model.added) ||
      draft.models.length !== catalogue.length);
  const served =
    provider?.capabilities[capability]?.models ?? preset?.capabilities[capability]?.models ?? [];
  const extras = extrasOf();
  const calledAt = draft.baseUrl.trim() || registry?.defaultBaseUrl || '';

  /** What belongs to the user, for a service that is there (or needs nothing to be). */
  function extrasOf(): ReactNode {
    if (!entry || entry.state === 'server-only' || !entry.provider) return null;
    const props = { view, apply, entry };
    if (capability === 'tts') return <TTSSettings key={entry.id} {...props} />;
    if (capability === 'asr') return <ASRSettings key={entry.id} {...props} />;
    if (capability === 'image' && entry.registryId === 'comfyui-image')
      return <ImageSettings {...props} />;
    if (capability === 'document') return <PDFSettings {...props} />;
    if (capability === 'webSearch' && entry.registryId === 'claude')
      return <WebSearchSettings {...props} />;
    return null;
  }

  const secret = (
    id: string,
    value: string,
    set: (value: string) => void,
    placeholder: string,
    invalid: boolean,
  ) => (
    <div className="relative min-w-0 flex-1">
      <Input
        id={id}
        name={id}
        data-reveal=""
        data-secured=""
        type={reveal ? 'text' : 'password'}
        autoComplete="new-password"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        aria-invalid={invalid || undefined}
        onChange={(event) => set(event.target.value)}
      />
      <CredentialStorageHint />
      <RevealKeyButton shown={reveal} onToggle={() => setReveal(!reveal)} />
    </div>
  );
  const keyId = `${capability}-api-key-${custom ? 'custom' : entry.id}`;
  const keyPlaceholder = storedKey
    ? t(`${SC}.keyStoredPlaceholder`, { mask: provider?.key?.mask ?? '' })
    : t('settings.quickAccess.keyPlaceholder', { name: entryName(entry, capability, t) });

  return (
    <SubView
      back={{ label: back, onBack, showLabel: true }}
      crumbs={[]}
      aside={
        <nav className="hidden min-w-0 items-center gap-1.5 text-xs text-(--settings-mute) @2xl:flex">
          <button
            type="button"
            onClick={onMain}
            className="settings-focus rounded outline-none hover:text-foreground"
          >
            {t('settings.modelServices.nav')}
          </button>
          <span className="text-(--settings-faint)">/</span>
          <button
            type="button"
            onClick={onBack}
            className="settings-focus rounded outline-none hover:text-foreground"
          >
            {t(group.nameKey)}
          </button>
          <span className="text-(--settings-faint)">/</span>
          <span className="max-w-40 truncate font-medium text-foreground">{name}</span>
        </nav>
      }
    >
      <SubViewTitle
        icon={
          <ServiceLogo src={entryIcon(entry, capability)} size={40} className="rounded-[10px]" />
        }
        aside={
          links && (
            <a
              href={links[locale.toLowerCase().startsWith('zh') ? 'domestic' : 'international']}
              target="_blank"
              rel="noopener noreferrer"
              className="settings-focus inline-flex items-center gap-1 rounded-md text-[13px] font-medium text-(--settings-accent-ink) outline-none hover:underline"
            >
              {t('settings.providerLinks.getApiKey')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          )
        }
      >
        {name}
      </SubViewTitle>

      {entry.state === 'server-only' && entry.registryId === 'searxng' && view.allowUserKeys ? (
        <SettingsNote>{t('settings.searxngServerOnlyNotice')}</SettingsNote>
      ) : (
        <ServiceNotice view={view} entry={entry} capability={capability} />
      )}

      {connection && (
        <form
          ref={form}
          data-testid="provider-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
          className="settings-panel flex flex-col gap-3.5"
        >
          {(custom || basis.name || preset?.id === 'openai-compatible') && (
            <Field
              label={t('settings.providerName')}
              htmlFor={`${ids}-name`}
              error={problems.has('name') ? t(`${SF}.needName`) : undefined}
            >
              <Input
                id={`${ids}-name`}
                name="provider-name"
                value={draft.name}
                placeholder={t('settings.providerNamePlaceholder')}
                aria-invalid={problems.has('name') || undefined}
                onChange={(event) => update({ name: event.target.value })}
              />
            </Field>
          )}
          {custom && !found && capability === 'chat' && (
            <Field label={t(`${SF}.protocol`)}>
              <SettingsSegments
                label={t(`${SF}.protocol`)}
                value={draft.protocol}
                options={PROTOCOLS.filter((item) =>
                  view.presets.some((known) => known.id === item.preset),
                ).map((item) => ({ value: item.preset as string, label: t(item.nameKey) }))}
                onChange={(protocol) => update({ protocol })}
              />
            </Field>
          )}

          {keyShown && (
            <Field
              label="API Key"
              error={problems.has('key') ? t('settings.quickAccess.keyRequired') : undefined}
              hint={
                (provider?.key?.unreadable && (
                  <span className="text-(--settings-warn-ink)">{t(`${SC}.keyUnreadable`)}</span>
                )) ||
                (entry.metadata?.credentialPresets?.length &&
                  t('settings.webFetchSharedKeyHint')) ||
                (capability === 'webSearch' && !keyNeeded && t('settings.webSearchApiKeyOptional'))
              }
            >
              <div className="flex flex-wrap items-center gap-2">
                {doubao &&
                  secret(
                    'tts-app-id-doubao-tts',
                    draft.appId,
                    (appId) => update({ appId }),
                    storedKey ? keyPlaceholder : t('settings.doubaoAppId'),
                    problems.has('key') && !draft.appId.trim(),
                  )}
                {secret(
                  keyId,
                  draft.apiKey,
                  (apiKey) => update({ apiKey, dropKey: false }),
                  draft.dropKey
                    ? t(`${SF}.keyDropped`)
                    : doubao && !storedKey
                      ? t('settings.doubaoAccessKey')
                      : keyPlaceholder,
                  problems.has('key'),
                )}
                {storedKey && !keyNeeded && !draft.dropKey && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => update({ dropKey: true, apiKey: '' })}
                  >
                    {t(`${SC}.removeKey`)}
                  </Button>
                )}
              </div>
            </Field>
          )}
          {!keyShown && (
            <Field label="API Key">
              <p className="settings-readonly">{t(`${SF}.noKey`)}</p>
            </Field>
          )}

          {addressEditable ? (
            <Field
              label="Base URL"
              htmlFor={`${ids}-url`}
              error={problems.has('baseUrl') ? t(`${SF}.needUrl`) : undefined}
              hint={
                region
                  ? t(`${SC}.regionalEndpointHint`, { template: region })
                  : draft.baseUrl.trim() &&
                    Object.keys(preset?.capabilities ?? {}).length > 1 &&
                    t(`${SC}.endpointChatOnly`)
              }
            >
              <Input
                id={`${ids}-url`}
                name="base-url"
                type="url"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={draft.baseUrl}
                placeholder={
                  region ??
                  (custom
                    ? 'https://api.example.com/v1'
                    : (registry?.baseUrlPlaceholder ?? address ?? 'https://api.example.com/v1'))
                }
                aria-invalid={problems.has('baseUrl') || undefined}
                onChange={(event) => update({ baseUrl: event.target.value })}
              />
              {!custom && !!registry?.alternateBaseUrls?.length && (
                <SettingsSegments
                  size="sm"
                  label="Base URL"
                  value={calledAt}
                  options={registry.alternateBaseUrls.map((alternate) => ({
                    value: alternate.url,
                    label: t(alternate.label),
                  }))}
                  onChange={(url) =>
                    // The default address is no address of the provider's own.
                    update({ baseUrl: url === registry.defaultBaseUrl ? '' : url })
                  }
                />
              )}
            </Field>
          ) : (
            address && (
              <Field
                label="Base URL"
                hint={multiHost ? t(`${SC}.multiHostEndpoints`) : undefined}
              >
                <p className="settings-readonly">{address}</p>
              </Field>
            )
          )}

          {listed && (
            <Field
              label={t(`${SF}.models`)}
              error={problems.has('models') ? t(`${SF}.needModel`) : undefined}
              hint={entry.registryId === 'azure' && t('settings.azureDeploymentHint')}
            >
              <ModelListField
                models={draft.models}
                options={listed === 'chat'}
                invalid={problems.has('models')}
                fetching={busy === 'fetch'}
                onFetch={
                  listed === 'chat' &&
                  registry?.supportsModelDiscovery !== false &&
                  (preset?.supportsModelDiscovery !== false || !!draft.baseUrl.trim())
                    ? fetchModels
                    : undefined
                }
                onReset={
                  changedList
                    ? () =>
                        update({
                          models: modelDrafts(preset, undefined, listed),
                        })
                    : undefined
                }
                onChange={(models) => update({ models })}
              />
            </Field>
          )}
          {!listed && served.length > 0 && (
            <Field label={t(`${SF}.models`)}>
              <ul className="flex min-h-8 flex-wrap items-center gap-1.5" data-testid="model-names">
                {served.map((model) => (
                  <li
                    key={model.id}
                    title={model.id}
                    className="max-w-full truncate rounded-md bg-(--settings-tint) px-2 py-0.5 text-xs leading-5 text-(--settings-soft)"
                  >
                    {model.name}
                  </li>
                ))}
              </ul>
            </Field>
          )}

          {/* What a test or a load came to stands right above the buttons. */}
          <TestResult outcome={test} />
          {/* Stays at the edge of the page while a long form scrolls. */}
          <div className="settings-panel-foot sticky bottom-0 z-10 mt-0 flex flex-wrap items-center gap-2">
            {entry.state === 'workspace' && !account && (
              <ConfirmButton
                label={t(`${SF}.remove`)}
                confirmLabel={t(`${SF}.confirmRemove`)}
                disabled={busy !== null}
                onConfirm={async () => {
                  if (await removeServiceProvider(view, apply, entry.id, t)) onBack();
                }}
              />
            )}
            {TESTABLE.has(capability) && (keyShown || addressEditable) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={runTest}
              >
                {busy === 'test' && <Loader2 className="animate-spin" aria-hidden="true" />}
                {t(dirty || !provider ? `${SF}.saveAndTest` : 'settings.testConnection')}
              </Button>
            )}
            <span className="flex-1" />
            <Button ref={cancel} type="button" size="sm" variant="ghost" onClick={onBack}>
              {t('settings.cancelEdit')}
            </Button>
            <Button type="submit" size="sm" disabled={busy !== null}>
              {busy === 'save' && <Loader2 className="animate-spin" aria-hidden="true" />}
              {t(`${SF}.save`)}
            </Button>
          </div>
        </form>
      )}
      {!preset && custom && <SettingsNote warn>{t(`${SC}.serverOnlyPolicy`)}</SettingsNote>}
      {extras}
    </SubView>
  );
}
