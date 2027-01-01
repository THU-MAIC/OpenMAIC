'use client';

// One capability's services: the ones added, with the one in use marked, and the
// ones to add as equal cards. Everything here opens in place.

import { useState, type ReactNode } from 'react';
import { Check, ChevronRight, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { useI18n } from '@/lib/hooks/use-i18n';
import { findSlot, type ApplyChange, type ModelSettingsView } from '@/lib/model-settings/client';
import { modelName, PROVIDER_ONLY_CAPABILITIES } from '@/lib/model-settings/edit';
import { assignService, type ServiceEntry } from '@/lib/model-settings/services';
import { personalAccountPlan } from '@/lib/model-settings/server-accounts';
import { canAddService, slotEditable } from '@/lib/model-settings/shape';
import { cn } from '@/lib/utils';

import {
  CAPABILITY_GROUPS,
  type CapabilityGroup,
  type CapabilityGroupId,
  type CapabilityPart,
} from './capability-groups';
import { applyErrorText } from './models/slot-meta';
import {
  canAddCustom,
  capabilityPlans,
  capabilityServices,
  hasSettings,
  isLocalService,
  needsKey,
} from './service-catalog';
import { entryIcon, entryName, isEntryConfigured } from './service-display';
import { ServiceLogo } from './service-logo';
import { serviceName } from './service-summary';
import { SettingsNote, SettingsSegments, SettingsTooltip } from './settings-layout';
import { SettingsTag, SubView, SubViewTitle } from './sub-view';
import { useChatPickerProviders } from './use-llm-picker-groups';

const SV = 'settings.serviceView';

/** More services than this get a search box. */
const SEARCH_FROM = 8;

/** The six capabilities as marks, to move between their views; the open one has its name. */
function CapabilitySwitcher({
  current,
  onSwitch,
}: {
  current: CapabilityGroupId;
  onSwitch: (group: CapabilityGroupId) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t('settings.capability.title')}
      className="flex gap-0.5 rounded-lg bg-(--settings-track) p-0.5"
    >
      {CAPABILITY_GROUPS.map(({ id, nameKey, icon: Icon }) => {
        const on = id === current;
        const button = (
          <button
            type="button"
            aria-pressed={on}
            aria-label={t(nameKey)}
            onClick={() => !on && onSwitch(id)}
            className={cn(
              'settings-focus flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none transition-colors',
              on
                ? 'bg-(--settings-chip) text-foreground shadow-[0_1px_2px_rgba(17,17,26,0.1)]'
                : 'text-(--settings-mute) hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
            {on && <span className="whitespace-nowrap">{t(nameKey)}</span>}
          </button>
        );
        return on ? (
          <span key={id}>{button}</span>
        ) : (
          <SettingsTooltip key={id} label={t(nameKey)}>
            {button}
          </SettingsTooltip>
        );
      })}
    </div>
  );
}

/** A provider to add, as one card of the grid. */
function ProviderCard({
  logo,
  name,
  tag,
  added,
  onClick,
  ...rest
}: {
  logo: ReactNode;
  name: string;
  tag?: string;
  added?: boolean;
  onClick: () => void;
  'data-testid'?: string;
  id?: string;
}) {
  const { t } = useI18n();
  return (
    <li>
      <button
        {...rest}
        type="button"
        onClick={onClick}
        className="settings-tile settings-focus flex min-h-[58px] w-full items-center gap-3 rounded-[11px] border bg-(--settings-card) px-3 py-2.5 text-start outline-none"
      >
        {logo}
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 truncate text-[13.5px] font-medium" title={name}>
            {name}
          </span>
          {tag && <SettingsTag>{tag}</SettingsTag>}
        </span>
        {added ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-(--settings-ok-ink)">
            <Check className="size-3.5" aria-hidden="true" />
            {t(`${SV}.addedMark`)}
          </span>
        ) : (
          <ChevronRight
            className="size-4 shrink-0 text-(--settings-faint) rtl:rotate-180"
            aria-hidden="true"
          />
        )}
      </button>
    </li>
  );
}

export function CapabilityView({
  view,
  apply,
  group,
  part,
  onPart,
  onSwitch,
  onBack,
  onOpen,
  onCustom,
  onPlan,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  group: CapabilityGroup;
  part: CapabilityPart;
  onPart: (part: CapabilityPart) => void;
  onSwitch: (group: CapabilityGroupId) => void;
  onBack: () => void;
  /** Opens a service's form. */
  onOpen: (entryId: string) => void;
  onCustom: () => void;
  onPlan: (presetId: string) => void;
}) {
  const { t } = useI18n();
  const { capability } = part;
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const slot = findSlot(view, part.slot);
  const editable = slotEditable(slot);
  const effective = slot?.effective;
  const chatProviders = useChatPickerProviders(capability === 'chat' ? view : null);

  const { added: all, services } = capabilityServices(view, capability);
  // An account that is signed out serves nothing: its card is under quick access.
  const added = all
    .filter(
      (entry) =>
        capability !== 'chat' || chatProviders.some((provider) => provider.id === entry.id),
    )
    .map((entry) => ({
      entry,
      current: effective?.status === 'assigned' && effective.providerId === entry.id,
    }))
    .sort((a, b) => Number(b.current) - Number(a.current));
  const plans = editable ? capabilityPlans(view, group) : [];
  const custom = canAddCustom(view, capability);
  const name = t(part.nameKey);

  const use = async (entry: ServiceEntry) => {
    setBusy(entry.id);
    try {
      const model = PROVIDER_ONLY_CAPABILITIES.includes(capability)
        ? undefined
        : entry.provider?.capabilities[capability]?.models[0]?.id;
      const result = await assignService(apply, view, entry, part.slot, model);
      if (!result.ok) toast.error(applyErrorText(result, t));
    } finally {
      setBusy(null);
    }
  };

  /** The model in use, or how many there are; then the key's mask. */
  const facts = (entry: ServiceEntry, current: boolean) => {
    const models = entry.provider?.capabilities[capability]?.models ?? [];
    const used =
      current && effective?.status === 'assigned' && effective.modelId
        ? modelName(view, capability, entry.id, effective.modelId)
        : undefined;
    return [
      used,
      models.length > 1 || (!used && models.length)
        ? t(`${SV}.models`, { n: models.length })
        : undefined,
      entry.provider?.key?.mask,
    ].filter(Boolean);
  };

  const tagOf = (entry: ServiceEntry) => {
    if (entry.state === 'server-only') return t('settings.modelServices.byAdministrator');
    if (isLocalService(entry, capability)) return t(`${SV}.local`);
    if (!needsKey(view, entry, capability)) return t(`${SV}.free`);
    return undefined;
  };

  const wanted = query.trim().toLowerCase();
  const matches = (text: string) => !wanted || text.toLowerCase().includes(wanted);
  const shown = services
    .map((entry) => ({ entry, name: entryName(entry, capability, t) }))
    .filter((item) => matches(`${item.name} ${item.entry.registryId}`))
    // What the workspace cannot set up itself comes last.
    .sort(
      (a, b) => Number(a.entry.state === 'server-only') - Number(b.entry.state === 'server-only'),
    );
  const shownPlans = plans.filter(({ plan }) => matches(plan.name));
  // The ChatGPT account is one of the plans, while it is not signed in.
  const chatgpt =
    editable && capability === 'chat'
      ? personalAccountPlan(view, canAddService(view, 'chat'))
      : undefined;
  const chatgptName = t('settings.providerNames.chatgpt-plan');
  const showChatgpt =
    !!chatgpt && !added.some(({ entry }) => entry.id === chatgpt.id) && matches(chatgptName);
  const total = services.length + plans.length;
  /** A plan sold under one name in both regions says which of the two it is. */
  const planTag = ({ plan }: (typeof plans)[number]) => {
    const twin = plans.some((other) => other.plan !== plan && other.plan.name === plan.name);
    return twin && plan.region
      ? `${t(`${SV}.plan`)} · ${t(`settings.providerLinks.${plan.region}`)}`
      : t(`${SV}.plan`);
  };

  return (
    <SubView
      back={{ label: t(`${SV}.back`, { name: t('settings.modelServices.nav') }), onBack }}
      crumbs={[
        { label: t('settings.modelServices.nav'), onClick: onBack },
        { label: t(group.nameKey) },
      ]}
      aside={<CapabilitySwitcher current={group.id} onSwitch={onSwitch} />}
    >
      <SubViewTitle
        aside={
          group.parts.length > 1 && (
            <SettingsSegments
              label={t(group.nameKey)}
              value={part.slot}
              options={group.parts.map((entry) => ({
                value: entry.slot,
                label: t(entry.nameKey),
              }))}
              onChange={(slotId) =>
                onPart(group.parts.find((entry) => entry.slot === slotId) ?? part)
              }
            />
          )
        }
      >
        {t(`${SV}.heading`, { name: t(group.nameKey) })}
      </SubViewTitle>

      {slot && !editable && (
        <SettingsNote warn>{t('settings.modelSettings.card.lockedHint')}</SettingsNote>
      )}

      <section aria-labelledby="settings-added">
        <h3 id="settings-added" className="settings-label mb-2.5">
          {t(`${SV}.added`)}
        </h3>
        {added.length === 0 ? (
          <p className="rounded-xl border border-dashed border-(--settings-line-strong) px-4 py-5 text-center text-[13px] text-(--settings-mute)">
            {t(`${SV}.empty`, { name })}
          </p>
        ) : (
          <ul className="space-y-2">
            {added.map(({ entry, current }) => {
              const label = serviceName(view, capability, entry.id, t);
              const configured = isEntryConfigured(entry, capability);
              const line = facts(entry, current);
              return (
                <li
                  key={entry.id}
                  data-testid={`service-added-${entry.id}`}
                  className="flex min-h-[60px] flex-wrap items-center gap-x-3 gap-y-2 rounded-[11px] border bg-(--settings-card) px-3 py-2.5 shadow-(--settings-lift)"
                >
                  <ServiceLogo
                    src={entryIcon(entry, capability)}
                    size={34}
                    className="rounded-lg"
                  />
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold leading-5">
                      <span className="min-w-0 truncate" title={label}>
                        {label}
                      </span>
                      {entry.state === 'deployment' && (
                        <SettingsTag>{t('settings.modelServices.byAdministrator')}</SettingsTag>
                      )}
                    </p>
                    {!configured ? (
                      <p className="text-xs leading-4 text-(--settings-warn-ink)">
                        {t('settings.modelServices.keyNeeded')}
                      </p>
                    ) : (
                      line.length > 0 && (
                        <p
                          className="truncate text-xs leading-4 text-(--settings-mute)"
                          title={line.join(' · ')}
                        >
                          {line.join(' · ')}
                        </p>
                      )
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {current ? (
                      <span className="flex h-8 items-center gap-1.5 px-1.5 text-[13px] font-medium text-(--settings-ok-ink)">
                        <i className="size-1.5 rounded-full bg-(--settings-ok)" />
                        {t(`${SV}.current`)}
                      </span>
                    ) : (
                      editable &&
                      configured && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => void use(entry)}
                        >
                          {t(`${SV}.use`)}
                        </Button>
                      )
                    )}
                    {hasSettings(entry, capability) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        id={`service-edit-${entry.id}`}
                        aria-label={`${t(`${SV}.edit`)} ${label}`}
                        onClick={() => onOpen(entry.id)}
                      >
                        {t(`${SV}.edit`)}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {editable && (total > 0 || custom) && (
        <section aria-labelledby="settings-providers">
          <div className="mb-2.5 flex min-h-8 items-center justify-between gap-4">
            <h3 id="settings-providers" className="settings-label">
              {t(`${SV}.providers`)}
            </h3>
            {total > SEARCH_FROM && (
              <div className="relative w-52">
                <Search
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-(--settings-mute)"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  name="service-search"
                  value={query}
                  aria-label={t(`${SV}.search`)}
                  placeholder={t(`${SV}.search`)}
                  onChange={(event) => setQuery(event.target.value)}
                  className="h-8 ps-8 text-[13px]"
                />
              </div>
            )}
          </div>
          <ul className="grid grid-cols-1 gap-3 @lg:grid-cols-2" data-testid="provider-grid">
            {shown.map(({ entry, name: label }) => (
              <ProviderCard
                key={entry.id}
                id={`service-card-${entry.id}`}
                data-testid={`service-card-${entry.id}`}
                logo={
                  <ServiceLogo
                    src={entryIcon(entry, capability)}
                    size={34}
                    className="rounded-lg"
                  />
                }
                name={label}
                tag={tagOf(entry)}
                added={!!entry.provider}
                onClick={() => onOpen(entry.id)}
              />
            ))}
            {shownPlans.map(({ preset, plan }) => (
              <ProviderCard
                key={preset.id}
                id={`service-card-${preset.id}`}
                data-testid={`service-card-${preset.id}`}
                logo={<ServiceLogo src={plan.icon} size={34} className="rounded-lg" />}
                name={plan.name}
                tag={planTag({ preset, plan })}
                onClick={() => onPlan(preset.id)}
              />
            ))}
            {showChatgpt && (
              <ProviderCard
                id={`service-card-${CHATGPT_PLAN_PROVIDER_ID}`}
                data-testid={`service-card-${CHATGPT_PLAN_PROVIDER_ID}`}
                logo={<ServiceLogo src="/logos/openai.svg" size={34} className="rounded-lg" />}
                name={chatgptName}
                tag={t(`${SV}.plan`)}
                onClick={() => onPlan(CHATGPT_PLAN_PROVIDER_ID)}
              />
            )}
            {wanted && !shown.length && !shownPlans.length && !showChatgpt && (
              <li className="col-span-full py-3 text-center text-[13px] text-(--settings-mute)">
                {t(`${SV}.noMatch`)}
              </li>
            )}
            {custom && (
              <ProviderCard
                id="service-card-custom"
                data-testid="service-card-custom"
                logo={
                  <span className="grid size-[34px] shrink-0 place-items-center rounded-lg bg-(--settings-tint) text-(--settings-soft)">
                    <Plus className="size-4" aria-hidden="true" />
                  </span>
                }
                name={t(`${SV}.custom`)}
                onClick={onCustom}
              />
            )}
          </ul>
        </section>
      )}
    </SubView>
  );
}
