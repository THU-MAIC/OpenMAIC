'use client';

// The one control of a capability's row: which provider and model serve it, in a
// list grouped by connected provider. A choice is saved at once. For text, a model
// that can reason gets a thinking bar under the list. The last line leads to the
// providers themselves.

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Check, ChevronDown, Loader2, LockKeyhole } from 'lucide-react';
import { toast } from 'sonner';

import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { normalizeThinkingConfig, supportsConfigurableThinking } from '@/lib/ai/thinking-config';
import { useI18n } from '@/lib/hooks/use-i18n';
import type {
  ApplyChange,
  ApplyResult,
  ModelSettingsView,
  SlotView,
} from '@/lib/model-settings/client';
import {
  PROVIDER_ONLY_CAPABILITIES,
  modelChange,
  modelRef,
  providersFor,
  slotChange,
} from '@/lib/model-settings/edit';
import {
  assignService,
  keylessServices,
  slotThinking,
  thinkingChange,
} from '@/lib/model-settings/services';
import { canAddService, canResetToServerDefault, slotEditable } from '@/lib/model-settings/shape';
import type { ThinkingCapability, ThinkingConfig } from '@/lib/types/provider';
import { cn } from '@/lib/utils';

import type { CapabilityGroup, CapabilityPart } from '../capability-groups';
import {
  entryIcon,
  entryName,
  providerLogo,
  registryIdsFor,
  registryInfoFor,
} from '../service-display';
import { ServiceLogo } from '../service-logo';
import { groupTarget, isManagedModel, serviceName, slotTarget } from '../service-summary';
import { SettingsPopoverContent } from '../settings-dialog-context';
import { SettingsSegments, SettingsTooltip } from '../settings-layout';
import { useChatPickerProviders } from '../use-llm-picker-groups';
import { rovingKeys } from './roving-keys';
import { MS, applyErrorText } from './slot-meta';

type T = (key: string, options?: Record<string, unknown>) => string;

const PK = 'settings.picker';

/** One line of the list. */
interface Choice {
  key: string;
  name: string;
  current: boolean;
  run: () => Promise<ApplyResult>;
}

/** The choices of one provider; `whole` when the provider itself is the choice. */
interface ChoiceGroup {
  id: string;
  name: string;
  logo?: string;
  whole: boolean;
  choices: Choice[];
}

/** What the connected providers offer for a slot, the one in use first. */
function useChoiceGroups(
  view: ModelSettingsView,
  apply: ApplyChange,
  part: CapabilityPart,
  slot: SlotView | undefined,
  t: T,
): ChoiceGroup[] {
  const { capability } = part;
  const chatProviders = useChatPickerProviders(capability === 'chat' ? view : null);
  const effective = slot?.effective;
  const used = effective?.status === 'assigned' ? effective : undefined;
  const groups = useMemo(() => {
    if (!slot) return [];
    const providers = capability === 'chat' ? chatProviders : providersFor(view, capability);
    const listed = providers.map((provider): ChoiceGroup => {
      const models = provider.capabilities[capability]?.models ?? [];
      const whole = PROVIDER_ONLY_CAPABILITIES.includes(capability) || models.length === 0;
      const onProvider = used?.providerId === provider.id;
      const name = serviceName(view, capability, provider.id, t);
      const managed = isManagedModel(provider, capability);
      return {
        id: provider.id,
        name,
        logo: providerLogo(view, provider.id, capability),
        whole: whole || managed,
        choices: whole
          ? capability === 'chat'
            ? []
            : [
                {
                  key: provider.id,
                  name,
                  current: onProvider,
                  run: () => apply(modelChange(slot, provider.id), view),
                },
              ]
          : models.map((model, index) => ({
              key: modelRef(provider.id, model.id),
              name: managed ? name : model.name,
              // A provider chosen without a model runs its first one.
              current: onProvider && (used.modelId ? used.modelId === model.id : index === 0),
              run: () => apply(modelChange(slot, modelRef(provider.id, model.id)), view),
            })),
      };
    });
    // Services that need no key, like the browser's own speech: choosing one adds it.
    const keyless =
      capability === 'chat' || !canAddService(view, capability)
        ? []
        : keylessServices(
            view,
            capability,
            registryIdsFor(view, capability),
            registryInfoFor(view, capability).requiresApiKey,
          );
    return [
      ...listed,
      ...keyless.map((entry): ChoiceGroup => {
        const name = entryName(entry, capability, t);
        return {
          id: entry.id,
          name,
          logo: entryIcon(entry, capability),
          whole: true,
          choices: [
            {
              key: entry.id,
              name,
              current: false,
              run: () => assignService(apply, view, entry, slot.slot),
            },
          ],
        };
      }),
    ].filter((group) => group.choices.length > 0);
  }, [apply, capability, chatProviders, slot, t, used, view]);

  // The provider in use when the list opened leads it, and stays put while the
  // user switches back and forth.
  const [leading] = useState(used?.providerId);
  return useMemo(
    () => [...groups].sort((a, b) => Number(b.id === leading) - Number(a.id === leading)),
    [groups, leading],
  );
}

/** What the thinking bar offers for a model, and which of it is set. */
export function thinkingOptions(capability: ThinkingCapability | undefined, slot: SlotView) {
  if (!supportsConfigurableThinking(capability)) return undefined;
  const { control } = capability;
  const own = slotThinking(slot);
  const config = own && normalizeThinkingConfig(capability, own);
  if (control === 'effort' || control === 'level') {
    const all: readonly string[] =
      (control === 'effort' ? capability.effortValues : capability.levelValues) ?? [];
    const usual = ['low', 'medium', 'high'].filter((value) => all.includes(value));
    const current = control === 'effort' ? config?.effort : config?.level;
    // A model without the usual steps shows its own; one set elsewhere stays visible.
    const values = usual.length ? usual : all.filter((value) => value !== 'none');
    const shown = current && !values.includes(current) ? [...values, current] : values;
    if (!shown.length) return undefined;
    return {
      values: ['auto', ...shown],
      current: current ?? 'auto',
      configOf: (value: string): ThinkingConfig | undefined =>
        value === 'auto'
          ? undefined
          : ({
              mode: value === 'none' ? 'disabled' : 'enabled',
              [control]: value,
            } as ThinkingConfig),
    };
  }
  if (control === 'budget-only') return undefined;
  return {
    values: ['auto', 'disabled', 'enabled'],
    current: config?.mode === 'disabled' || config?.mode === 'enabled' ? config.mode : 'auto',
    configOf: (value: string): ThinkingConfig | undefined =>
      value === 'auto' ? undefined : { mode: value as ThinkingConfig['mode'] },
  };
}

const THINKING_LABEL: Record<string, string> = {
  auto: `${PK}.auto`,
  low: `${PK}.low`,
  medium: `${PK}.medium`,
  high: `${PK}.high`,
  none: `${PK}.off`,
  disabled: `${PK}.off`,
  enabled: `${PK}.on`,
};

function ThinkingBar({
  view,
  apply,
  slot,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  slot: SlotView;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const effective = slot.effective;
  if (effective.status !== 'assigned' || !slotEditable(slot)) return null;
  const capability = view.providers
    .find((provider) => provider.id === effective.providerId)
    ?.capabilities.chat?.models.find((model) => model.id === effective.modelId)
    ?.capabilities?.thinking;
  // On the server's default model, choosing a depth makes that model the workspace's own choice.
  const editable =
    slot.assignment === undefined && slot.source.kind === 'default' && slot.serverDefault
      ? { ...slot, assignment: slot.serverDefault }
      : slot;
  const options = thinkingOptions(capability, editable);
  if (!options) return null;
  const save = async (value: string) => {
    const next = options.configOf(value);
    const change = thinkingChange(
      editable,
      next && (normalizeThinkingConfig(capability, next) ?? next),
    );
    if (!change) return;
    setBusy(true);
    try {
      const result = await apply(change, view);
      if (!result.ok) toast.error(applyErrorText(result, t));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-testid="picker-thinking"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t px-3 py-2"
    >
      <span className="text-xs font-medium text-(--settings-soft)">{t(`${PK}.thinking`)}</span>
      <SettingsSegments
        size="sm"
        label={t(`${PK}.thinking`)}
        value={options.current}
        disabled={busy}
        options={options.values.map((value) => ({
          value,
          label: THINKING_LABEL[value] ? t(THINKING_LABEL[value]) : value,
        }))}
        onChange={(value) => void save(value)}
      />
    </div>
  );
}

/** The list itself; mounted while the popover is open. */
export function PickerBody({
  view,
  apply,
  group,
  part,
  onPart,
  onDone,
  onManage,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  group: CapabilityGroup;
  part: CapabilityPart;
  onPart: (part: CapabilityPart) => void;
  onDone: () => void;
  onManage: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex max-h-[min(440px,var(--radix-popover-content-available-height,440px))] w-[304px] max-w-full flex-col overflow-hidden rounded-[inherit]">
      {group.parts.length > 1 && (
        <div className="border-b px-3 py-2">
          <SettingsSegments
            size="sm"
            label={t(group.nameKey)}
            value={part.slot}
            options={group.parts.map((entry) => ({ value: entry.slot, label: t(entry.nameKey) }))}
            onChange={(slot) => onPart(group.parts.find((entry) => entry.slot === slot) ?? part)}
          />
        </div>
      )}
      <Choices key={part.slot} view={view} apply={apply} part={part} onDone={onDone} />
      <button
        type="button"
        onClick={onManage}
        className="settings-focus flex h-10 shrink-0 items-center justify-between gap-2 border-t px-3 text-start text-[13px] font-medium text-(--settings-soft) outline-none transition-colors -outline-offset-2! hover:bg-(--settings-hover) hover:text-foreground"
      >
        {t(`${PK}.manage`)}
        <ArrowRight className="size-3.5 rtl:rotate-180" aria-hidden="true" />
      </button>
    </div>
  );
}

function Choices({
  view,
  apply,
  part,
  onDone,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  part: CapabilityPart;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const slot = view.slots.find((entry) => entry.slot === part.slot);
  const groups = useChoiceGroups(view, apply, part, slot, t);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);

  const measure = () => {
    const el = list.current;
    if (el) setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
  };
  // The choice in use is in view, and has the focus, when the list opens.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const row =
      el.querySelector<HTMLElement>('[data-picker-row][aria-pressed="true"]') ??
      el.querySelector<HTMLElement>('[data-picker-row]');
    let touched = false;
    const touch = () => {
      touched = true;
    };
    const show = () => {
      if (row && !touched) {
        el.scrollTop = row.offsetTop - (el.clientHeight - row.offsetHeight) / 2;
      }
      measure();
    };
    row?.focus({ preventScroll: true });
    show();
    // The popover gets its final height after it is placed.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(show);
    observer.observe(el);
    // From then on the list stays where the user has it.
    const events = ['pointerdown', 'wheel', 'keydown'] as const;
    events.forEach((name) => el.addEventListener(name, touch, { passive: true }));
    return () => {
      observer.disconnect();
      events.forEach((name) => el.removeEventListener(name, touch));
    };
  }, []);

  if (!slot) return null;
  const off = slot.effective.status === 'disabled';
  const choose = async (key: string, run: () => Promise<ApplyResult>, stay = false) => {
    setBusy(key);
    setError(null);
    try {
      const result = await run();
      if (!result.ok) return setError(applyErrorText(result, t));
      if (!stay) onDone();
    } finally {
      setBusy(null);
    }
  };
  const currentKey = groups.flatMap((group) => group.choices).find((choice) => choice.current)?.key;
  const firstKey = groups[0]?.choices[0]?.key;
  const stop = off ? 'off' : (currentKey ?? firstKey ?? 'off');

  const row = (
    { key, name, current, run }: Choice,
    { logo, indent, stay }: { logo?: ReactNode; indent?: boolean; stay?: boolean } = {},
  ) => (
    <button
      key={key}
      type="button"
      data-picker-row=""
      aria-pressed={current}
      tabIndex={key === stop ? 0 : -1}
      disabled={!!busy}
      title={name}
      onClick={() => (current ? onDone() : void choose(key, run, stay))}
      className={cn(
        'flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-start text-[13px] outline-none transition-colors hover:bg-(--settings-hover) focus-visible:shadow-[inset_0_0_0_2px_var(--settings-accent)] disabled:cursor-default',
        indent && 'ps-[33px]',
        current && 'font-semibold',
      )}
    >
      {logo}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {busy === key ? (
        <Loader2
          className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      ) : (
        current && (
          <Check
            className="size-3.5 shrink-0 text-(--settings-accent)"
            strokeWidth={2.4}
            aria-hidden="true"
          />
        )
      )}
    </button>
  );
  // Text stays open on a choice: the new model may have a thinking bar to set.
  const stay = part.capability === 'chat';

  return (
    <>
      <div
        ref={list}
        role="group"
        aria-label={t(part.nameKey)}
        data-testid={`picker-${part.slot}`}
        onScroll={measure}
        onKeyDown={rovingKeys}
        className={cn(
          'relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5',
          more && 'settings-fade-end',
        )}
      >
        {groups.map((group) =>
          group.whole ? (
            group.choices.map((choice) =>
              row(choice, {
                logo: <ServiceLogo src={group.logo} size={18} className="rounded-[5px]" />,
                stay,
              }),
            )
          ) : (
            <div key={group.id} role="group" aria-label={group.name} className="pb-1">
              <p className="flex h-7 items-center gap-2 px-2 text-xs font-medium text-(--settings-mute)">
                <ServiceLogo src={group.logo} size={16} className="rounded-[4px]" />
                <span className="min-w-0 truncate">{group.name}</span>
              </p>
              {group.choices.map((choice) => row(choice, { indent: true, stay }))}
            </div>
          ),
        )}
        {groups.length === 0 && (
          <p className="px-2.5 py-2 text-[13px] text-(--settings-mute)">
            {t('settings.serviceView.empty', { name: t(part.nameKey) })}
          </p>
        )}
        {(canResetToServerDefault(slot) || part.capability !== 'chat') && (
          <div className="mt-1 border-t pt-1">
            {canResetToServerDefault(slot) &&
              row({
                key: 'default',
                name: t(`${MS}.picker.resetDefault`),
                current: false,
                run: () => apply(slotChange(slot, { kind: 'follow' }), view),
              })}
            {part.capability !== 'chat' &&
              row({
                key: 'off',
                name: t(`${PK}.none`),
                current: off,
                run: () => apply(slotChange(slot, { kind: 'off' }), view),
              })}
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="border-t px-3 py-2 text-xs leading-5 text-(--settings-danger)">
          {error}
        </p>
      )}
      {part.capability === 'chat' && <ThinkingBar view={view} apply={apply} slot={slot} />}
    </>
  );
}

/** A model named after its provider ("DeepSeek Flash") says only the rest beside it. */
const withoutProvider = (model: string, provider: string) =>
  model.startsWith(`${provider} `) ? model.slice(provider.length + 1) : model;

/** Every row's control is the same size, so their edges line up. */
const PILL = 'settings-pill h-8 w-[164px] shrink-0 justify-between';

/** The control at the end of a capability's row. */
export function RowPicker({
  view,
  apply,
  group,
  onManage,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  group: CapabilityGroup;
  /** Goes to the capability's providers. */
  onManage: (part: CapabilityPart) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const target = groupTarget(view, group, t);
  const [part, setPart] = useState<CapabilityPart>(target?.part ?? group.parts[0]);
  if (!target) return null;
  const locked = !group.parts.some((entry) =>
    slotEditable(view.slots.find((slot) => slot.slot === entry.slot)),
  );

  const content = (
    <>
      {target.providerId && <ServiceLogo src={target.logo} size={18} className="rounded-[5px]" />}
      {/* One line for both: what does not fit is cut at the end, never a half of its own. */}
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-start',
          target.invalid && 'text-(--settings-warn-ink)',
          !target.providerId && !target.invalid && 'px-1 text-(--settings-mute)',
        )}
      >
        {target.provider ? (
          <>
            <span className="font-medium">{target.provider}</span>
            {target.model && (
              <span className="text-(--settings-soft)">
                <span className="text-(--settings-faint)"> · </span>
                {withoutProvider(target.model, target.provider)}
              </span>
            )}
          </>
        ) : (
          target.text
        )}
      </span>
    </>
  );

  if (locked) {
    return (
      <SettingsTooltip label={t(`${MS}.card.lockedHint`)}>
        <span className={PILL} tabIndex={0} title={target.text}>
          {content}
          <LockKeyhole className="size-3 shrink-0 text-(--settings-mute)" aria-hidden="true" />
        </span>
      </SettingsTooltip>
    );
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setPart(slotTarget(view, target.part, t)?.part ?? group.parts[0]);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          id={`settings-pick-${group.id}`}
          title={target.text}
          aria-label={t(`${MS}.card.edit`, { name: t(group.nameKey), value: target.text })}
          className={PILL}
        >
          {content}
          <ChevronDown className="size-3.5 shrink-0 text-(--settings-mute)" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <SettingsPopoverContent
        aria-label={t(group.nameKey)}
        // The list puts the focus on the choice in use.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <PickerBody
          view={view}
          apply={apply}
          group={group}
          part={part}
          onPart={setPart}
          onDone={() => setOpen(false)}
          onManage={() => {
            setOpen(false);
            onManage(part);
          }}
        />
      </SettingsPopoverContent>
    </Popover>
  );
}
